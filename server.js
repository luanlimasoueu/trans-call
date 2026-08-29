require("dotenv").config();

const crypto = require("crypto");
const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocket, WebSocketServer } = require("ws");
const twilio = require("twilio");
const { twiml } = twilio;

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const DEMO_MODE = String(process.env.DEMO_MODE || "").toLowerCase() === "true";
const TRIAL_VOICE_TEMPLATE_URL = "https://webhooks.twilio.com/v1/Voice/Template/voice_speech_recognition";
const DEFAULT_QUESTIONS = [
  "Qual o valor do frete que você está pedindo?",
  "Você consegue carregar hoje?",
  "Qual a origem e destino da carga?",
];

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname)));

const defaultTruckers = [
  {
    id: "contact-1",
    name: "Contato",
    phone: "+5511999990001",
    city: "Destino",
    openingRate: 4200,
    minimumRate: 3950,
    availabilityMinutes: 18,
    responseDelayMs: 900,
  },
];

const defaultRule = {
  targetRate: 4100,
  maxRounds: 4,
  maxWaitMinutes: 20,
};

const state = {
  jobs: new Map(),
  streamSessions: new Map(),
  voiceBridges: new Map(),
  eventLog: [],
  sseClients: new Set(),
  config: {
    demoMode: DEMO_MODE,
    baseUrl: BASE_URL,
    destinationPhoneNumber: "",
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || "",
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || "",
    twilioPhoneNumber: process.env.TWILIO_PHONE_NUMBER || "",
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiModel: process.env.OPENAI_MODEL || "gpt-live-transcribe",
    questions: [...DEFAULT_QUESTIONS],
    rule: { ...defaultRule },
    truckers: defaultTruckers.map((truck) => ({ ...truck })),
  },
};

function nowIso() {
  return new Date().toISOString();
}

function maskSecret(value) {
  if (!value) {
    return "";
  }
  if (value.length <= 8) {
    return "********";
  }
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function getRuntimeConfig() {
  return state.config;
}

function getPublicBaseUrl() {
  return getRuntimeConfig().baseUrl || BASE_URL;
}

function isPublicUrl(value) {
  if (!value) {
    return false;
  }

  try {
    const url = new URL(value);
    return !["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  } catch (error) {
    return false;
  }
}

function createTwilioClient(config) {
  if (!config.twilioAccountSid || !config.twilioAuthToken) {
    return null;
  }
  return twilio(config.twilioAccountSid, config.twilioAuthToken);
}

function hasTrialConfig(config = getRuntimeConfig()) {
  return Boolean(
    config.twilioAccountSid &&
      config.twilioAuthToken &&
      config.twilioPhoneNumber &&
      config.destinationPhoneNumber &&
      isPublicUrl(config.baseUrl) &&
      !config.demoMode
  );
}

function hasVoiceConfig(config = getRuntimeConfig()) {
  return Boolean(config.openaiApiKey && hasTrialConfig(config));
}

function buildOpenAiRealtimeUrl(model) {
  return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model || "gpt-realtime")}`;
}

function pushTranscript(job, truck, role, text) {
  const line = {
    at: nowIso(),
    role,
    text,
  };
  truck.transcripts.push(line);
  emitEvent("transcript", {
    jobId: job.id,
    sessionId: truck.sessionId,
    truckId: truck.id,
    role,
    text,
  });
  broadcastJob(job, `transcript:${truck.name}`);
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function cleanupVoiceBridge(streamSid, reason) {
  const bridge = state.voiceBridges.get(streamSid);
  if (!bridge) {
    return;
  }

  state.voiceBridges.delete(streamSid);

  if (bridge.openAiWs && bridge.openAiWs.readyState === WebSocket.OPEN) {
    try {
      bridge.openAiWs.close();
    } catch (error) {
      // ignore cleanup errors
    }
  }

  emitEvent("info", {
    message: "Voice bridge closed",
    streamSid,
    reason,
  });
}

function createVoiceBridge({ job, truck, streamSid, twilioWs }) {
  const config = getRuntimeConfig();
  if (!hasVoiceConfig(config)) {
    return null;
  }

  const openAiWs = new WebSocket(buildOpenAiRealtimeUrl(config.openaiModel), {
    headers: {
      Authorization: `Bearer ${config.openaiApiKey}`,
      "OpenAI-Beta": "realtime=v1",
    },
  });

  const bridge = {
    jobId: job.id,
    sessionId: truck.sessionId,
    truckId: truck.id,
    streamSid,
    twilioWs,
    openAiWs,
    greeted: false,
    assistantDelta: "",
    markSeq: 0,
  };

  state.voiceBridges.set(streamSid, bridge);

  openAiWs.on("open", () => {
    sendJson(openAiWs, {
      type: "session.update",
      session: {
        type: "realtime",
        model: config.openaiModel || "gpt-realtime",
        input_audio_format: "g711_ulaw",
        output_audio_format: "g711_ulaw",
        modalities: ["audio"],
        input_audio_transcription: {
          model: "gpt-4o-mini-transcribe",
          language: "pt",
        },
        turn_detection: {
          type: "server_vad",
          create_response: true,
          interrupt_response: true,
          prefix_padding_ms: 300,
          silence_duration_ms: 600,
          threshold: 0.5,
        },
        instructions:
          "Voce e um agente de voz em portugues brasileiro. Fale com clareza, naturalidade e frases curtas. Capture a fala do usuario, responda de forma objetiva e interrompa educadamente se o usuario pedir para parar ou encerrar.",
      },
    });
  });

  openAiWs.on("message", (buffer) => {
    let event;
    try {
      event = JSON.parse(buffer.toString("utf8"));
    } catch (error) {
      return;
    }

    if (event.type === "session.updated" && !bridge.greeted) {
      bridge.greeted = true;
      sendJson(openAiWs, {
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Cumprimente a pessoa e diga que estou pronto para conversar.",
            },
          ],
        },
      });
      sendJson(openAiWs, { type: "response.create" });
      return;
    }

    if (event.type === "conversation.item.input_audio_transcription.completed") {
      pushTranscript(job, truck, "user", event.transcript || "");
      truck.lastHeard = event.transcript || truck.lastHeard;
      broadcastJob(job, `user-transcript:${truck.name}`);
      return;
    }

    if (event.type === "response.output_audio_transcript.delta") {
      bridge.assistantDelta += event.delta || "";
      truck.lastHeard = bridge.assistantDelta;
      broadcastJob(job, `assistant-delta:${truck.name}`);
      return;
    }

    if (event.type === "response.output_audio_transcript.done") {
      if (event.transcript) {
        pushTranscript(job, truck, "assistant", event.transcript);
        truck.lastHeard = event.transcript;
      }
      bridge.assistantDelta = "";
      return;
    }

    if (event.type === "response.output_audio.delta") {
      sendJson(twilioWs, {
        event: "media",
        streamSid,
        media: {
          payload: event.delta,
        },
      });
      sendJson(twilioWs, {
        event: "mark",
        streamSid,
        mark: {
          name: `audio-${Date.now()}-${bridge.markSeq += 1}`,
        },
      });
      return;
    }

    if (event.type === "input_audio_buffer.speech_started") {
      sendJson(twilioWs, {
        event: "clear",
        streamSid,
      });
      emitEvent("info", {
        message: "Speech started; playback cleared",
        streamSid,
      });
      return;
    }

    if (event.type === "error") {
      emitEvent("warn", {
        message: "OpenAI realtime error",
        streamSid,
        error: event.error || event,
      });
      return;
    }
  });

  openAiWs.on("close", () => cleanupVoiceBridge(streamSid, "openai-close"));
  openAiWs.on("error", (error) => {
    emitEvent("warn", {
      message: "OpenAI websocket error",
      streamSid,
      error: error.message,
    });
  });

  return bridge;
}

function money(value) {
  return `R$ ${Number(value).toFixed(2)}`;
}

function getQuestionsFromConfig(config) {
  const questions = Array.isArray(config.questions) ? config.questions : [];
  return questions.map((question) => String(question).trim()).filter(Boolean);
}

function getQuestionForStep(job, step) {
  const questions = job.questions || [];
  return questions[step] || null;
}

function isStopAnswer(text) {
  const normalized = String(text || "").toLowerCase();
  return (
    normalized.includes("parar") ||
    normalized.includes("encerra") ||
    normalized.includes("sem interesse") ||
    normalized.includes("não quero") ||
    normalized.includes("nao quero")
  );
}

function makeQuestionTwiML({ job, questionIndex, introText }) {
  const response = new twiml.VoiceResponse();
  const question = getQuestionForStep(job, questionIndex);
  if (!question) {
    response.say(
      {
        voice: "alice",
        language: "pt-BR",
      },
      "Obrigado. Suas respostas foram registradas. Até a próxima."
    );
    response.hangup();
    return response.toString();
  }

  if (introText) {
    response.say(
      {
        voice: "alice",
        language: "pt-BR",
      },
      introText
    );
  }

  const gather = response.gather({
    input: "speech",
    language: "pt-BR",
    speechTimeout: "auto",
    action: `${getPublicBaseUrl()}/twilio/answer?jobId=${job.id}&step=${questionIndex}`,
    method: "POST",
    actionOnEmptyResult: true,
  });

  gather.say(
    {
      voice: "alice",
      language: "pt-BR",
    },
    `Pergunta ${questionIndex + 1}. ${question}`
  );

  return response.toString();
}

function emitEvent(type, payload) {
  const event = {
    id: crypto.randomUUID(),
    type,
    payload,
    timestamp: nowIso(),
  };

  state.eventLog.unshift(event);
  state.eventLog = state.eventLog.slice(0, 120);

  for (const client of state.sseClients) {
    client.write(`event: ${type}\n`);
    client.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}

function createJob() {
  const config = getRuntimeConfig();
  const destinationPhoneNumber = config.destinationPhoneNumber || config.truckers?.[0]?.phone || "";
  const job = {
    id: crypto.randomUUID(),
    createdAt: nowIso(),
    status: "idle",
    rule: { ...config.rule },
    winnerSessionId: null,
    selectedByRule: null,
    questions: [...(config.questions || DEFAULT_QUESTIONS)],
    currentQuestionIndex: 0,
    answers: [],
    truckers: [
      {
        id: "contact-1",
        name: "Destino",
        phone: destinationPhoneNumber,
        city: "Destino",
        openingRate: config.rule.targetRate,
        minimumRate: config.rule.targetRate,
        availabilityMinutes: config.rule.maxWaitMinutes,
        responseDelayMs: 0,
      },
    ].map((truck) => ({
      ...truck,
      sessionId: crypto.randomUUID(),
      callSid: null,
      streamSid: null,
      status: "pending",
      lastHeard: null,
      decision: "waiting",
      transcripts: [],
      score: 0,
      reason: null,
      negotiatedRate: null,
      answeredAt: null,
      endedAt: null,
    })),
  };

  state.jobs.set(job.id, job);
  return job;
}

function getJob(jobId) {
  return state.jobs.get(jobId);
}

function buildDashboardSnapshot() {
  const config = getRuntimeConfig();
  return {
    mode: hasTrialConfig(config) ? "twilio-trial" : "demo-simulado",
    baseUrl: config.baseUrl || BASE_URL,
    jobs: [...state.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    eventLog: state.eventLog,
    config: {
      demoMode: config.demoMode,
      baseUrl: config.baseUrl || "",
      destinationPhoneNumber: config.destinationPhoneNumber || "",
      twilioAccountSid: maskSecret(config.twilioAccountSid),
      twilioAuthToken: maskSecret(config.twilioAuthToken),
      twilioPhoneNumber: config.twilioPhoneNumber,
      questions: config.questions || [],
      hasTrialConfig: hasTrialConfig(config),
    },
  };
}

function scoreTruck(truck) {
  const openingAdvantage = Math.max(0, defaultRule.targetRate - truck.openingRate);
  const affordability = Math.max(0, truck.minimumRate - defaultRule.targetRate);
  return Number(
    (
      truck.availabilityMinutes * 2.5 -
      truck.responseDelayMs / 100 +
      openingAdvantage / 10 -
      affordability / 20
    ).toFixed(2)
  );
}

function pickNegotiator(job) {
  const eligible = job.truckers
    .filter((truck) => truck.status === "answered" || truck.status === "streaming" || truck.status === "simulated")
    .map((truck) => ({
      ...truck,
      score: scoreTruck(truck),
      canMeetTarget: truck.minimumRate <= job.rule.targetRate,
      margin: truck.minimumRate - job.rule.targetRate,
    }));

  if (!eligible.length) {
    return null;
  }

  const sorted = eligible.sort((a, b) => {
    if (a.canMeetTarget !== b.canMeetTarget) {
      return a.canMeetTarget ? -1 : 1;
    }
    if (a.score !== b.score) {
      return b.score - a.score;
    }
    return a.minimumRate - b.minimumRate;
  });

  return sorted[0];
}

function broadcastJob(job, note) {
  emitEvent("job-update", {
    note,
    job: normalizeJob(job),
  });
}

function normalizeJob(job) {
  return {
    id: job.id,
    createdAt: job.createdAt,
    status: job.status,
    rule: job.rule,
    winnerSessionId: job.winnerSessionId,
    selectedByRule: job.selectedByRule,
    questions: job.questions,
    currentQuestionIndex: job.currentQuestionIndex,
    answers: job.answers,
    truckers: job.truckers.map((truck) => ({
      id: truck.id,
      sessionId: truck.sessionId,
      name: truck.name,
      phone: truck.phone,
      city: truck.city,
      openingRate: truck.openingRate,
      minimumRate: truck.minimumRate,
      availabilityMinutes: truck.availabilityMinutes,
      responseDelayMs: truck.responseDelayMs,
      callSid: truck.callSid,
      streamSid: truck.streamSid,
      status: truck.status,
      lastHeard: truck.lastHeard,
      decision: truck.decision,
      score: truck.score,
      reason: truck.reason,
      negotiatedRate: truck.negotiatedRate,
      answeredAt: truck.answeredAt,
      endedAt: truck.endedAt,
    })),
  };
}

function updateTruck(job, sessionId, patch) {
  const truck = job.truckers.find((item) => item.sessionId === sessionId);
  if (!truck) {
    return null;
  }
  Object.assign(truck, patch);
  return truck;
}

async function stopLosers(job, winnerSessionId, reason) {
  const config = getRuntimeConfig();
  const twilioClient = createTwilioClient(config);
  const losers = job.truckers.filter((truck) => truck.sessionId !== winnerSessionId);
  for (const loser of losers) {
    loser.decision = "stopped";
    loser.reason = reason;
    loser.status = loser.status === "answered" || loser.status === "streaming" ? "stopping" : "stopped";
    loser.endedAt = nowIso();

    if (!config.demoMode && twilioClient && loser.callSid) {
      try {
        await twilioClient.calls(loser.callSid).update({ status: "completed" });
      } catch (error) {
        emitEvent("warn", {
          message: "Falha ao encerrar chamada da concorrente",
          callSid: loser.callSid,
          error: error.message,
        });
      }
    }
  }
}

async function finalizeWinner(job, winnerTruck, negotiatedRate, reason) {
  const config = getRuntimeConfig();
  const twilioClient = createTwilioClient(config);
  winnerTruck.decision = "won";
  winnerTruck.status = "completed";
  winnerTruck.negotiatedRate = negotiatedRate;
  winnerTruck.reason = reason;
  winnerTruck.endedAt = nowIso();

  if (!config.demoMode && twilioClient && winnerTruck.callSid) {
    try {
      await twilioClient.calls(winnerTruck.callSid).update({ status: "completed" });
    } catch (error) {
      emitEvent("warn", {
        message: "Falha ao encerrar chamada vencedora",
        callSid: winnerTruck.callSid,
        error: error.message,
      });
    }
  }

  job.status = "completed";
  job.winnerSessionId = winnerTruck.sessionId;
  job.selectedByRule = reason;

  await stopLosers(job, winnerTruck.sessionId, reason);
  broadcastJob(job, `winner:${winnerTruck.name}`);
}

async function negotiate(job, truck) {
  let currentOffer = truck.openingRate;
  let round = 0;

  while (round < job.rule.maxRounds) {
    round += 1;
    const concession = Math.max(50, Math.round((currentOffer - job.rule.targetRate) * 0.35));
    currentOffer = Math.max(job.rule.targetRate, currentOffer - concession);

    truck.transcripts.push({
      at: nowIso(),
      role: "agent",
      text: `Posso fechar em ${money(currentOffer)}?`,
    });

    truck.lastHeard = `Round ${round}: offer ${money(currentOffer)}`;
    truck.decision = "countering";
    truck.negotiatedRate = currentOffer;
    truck.score = scoreTruck(truck);
    broadcastJob(job, `counteroffer:${truck.name}:${money(currentOffer)}`);

    if (currentOffer <= job.rule.targetRate) {
      await finalizeWinner(job, truck, currentOffer, "target-rate-achieved");
      return;
    }
  }

  truck.decision = "rejected";
  truck.reason = "max-rounds-reached";
  truck.status = "rejected";
  truck.endedAt = nowIso();
  broadcastJob(job, `rejected:${truck.name}`);
}

function makeStreamTwiML({ jobId, sessionId, truckId }) {
  const publicBaseUrl = getPublicBaseUrl();
  const response = new twiml.VoiceResponse();
  response.say(
    {
      voice: "alice",
      language: "pt-BR",
    },
    "Olá. Você foi conectado ao agente de negociação. Por favor, aguarde."
  );

  const connect = response.connect();
  const stream = connect.stream({
    url: `${publicBaseUrl.replace(/^https?/, "wss")}/twilio/stream`,
  });
  stream.parameter({ name: "jobId", value: jobId });
  stream.parameter({ name: "sessionId", value: sessionId });
  stream.parameter({ name: "truckId", value: truckId });

  return response.toString();
}

async function startJob({ mode }) {
  const config = getRuntimeConfig();
  const twilioClient = createTwilioClient(config);
  const job = createJob();
  job.status = "dialing";
  broadcastJob(job, "job-created");

  if (
    mode === "demo" ||
    config.demoMode ||
    !twilioClient ||
    !config.twilioPhoneNumber ||
    !config.destinationPhoneNumber
  ) {
    await runDemoJob(job);
    return job;
  }

  await Promise.all(
    job.truckers.map(async (truck) => {
      try {
        const call = await twilioClient.calls.create({
          to: truck.phone,
          from: config.twilioPhoneNumber,
          url: `${getPublicBaseUrl()}/twilio/voice?jobId=${job.id}`,
          method: "POST",
        });

        truck.callSid = call.sid;
        truck.status = "queued";
        broadcastJob(job, `call-created:${truck.name}`);
      } catch (error) {
        truck.status = "error";
        truck.reason = error.message;
        broadcastJob(job, `call-error:${truck.name}`);
      }
    })
  );

  return job;
}

async function runDemoJob(job) {
  emitEvent("info", { message: "Executando em modo demo sem Twilio" });

  for (const truck of job.truckers) {
    setTimeout(() => {
      truck.callSid = `SIM-${truck.sessionId.slice(0, 8)}`;
      truck.status = "answered";
      truck.answeredAt = nowIso();
      truck.score = scoreTruck(truck);
      truck.decision = "listening";
      truck.transcripts.push({
        at: nowIso(),
        role: "trucker",
        text: `Tenho interesse, minha abertura é ${money(truck.openingRate)}.`,
      });
      broadcastJob(job, `answered:${truck.name}`);
    }, truck.responseDelayMs);
  }

  setTimeout(async () => {
    const winner = pickNegotiator(job);
    if (!winner) {
      job.status = "failed";
      broadcastJob(job, "no-eligible-trucker");
      return;
    }

    const truck = updateTruck(job, winner.sessionId, {
      status: "simulated",
      decision: "selected",
      score: winner.score,
      lastHeard: "selected by rule engine",
    });

    if (!truck) {
      return;
    }

    job.status = "negotiating";
    broadcastJob(job, `selected:${truck.name}`);
    await negotiate(job, truck);
  }, 1700);
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/state", (_req, res) => {
  res.json(buildDashboardSnapshot());
});

app.post("/api/start", async (_req, res) => {
  const job = await startJob({ mode: DEMO_MODE ? "demo" : "real" });
  res.json({ ok: true, job: normalizeJob(job), mode: buildDashboardSnapshot().mode });
});

app.post("/api/config", (req, res) => {
  const incoming = req.body || {};
  const questions =
    typeof incoming.questions === "string"
      ? incoming.questions
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
      : Array.isArray(incoming.questions)
        ? incoming.questions.map((line) => String(line).trim()).filter(Boolean)
        : getQuestionsFromConfig(state.config);
  state.config = {
    ...state.config,
    demoMode: Boolean(incoming.demoMode),
    baseUrl: (incoming.baseUrl || state.config.baseUrl || BASE_URL).replace(/\/$/, ""),
    destinationPhoneNumber: incoming.destinationPhoneNumber || state.config.destinationPhoneNumber || "",
    twilioAccountSid: incoming.twilioAccountSid || "",
    twilioAuthToken: incoming.twilioAuthToken || "",
    twilioPhoneNumber: incoming.twilioPhoneNumber || "",
    questions: questions.length ? questions : [...DEFAULT_QUESTIONS],
  };

  emitEvent("info", { message: "Configuração atualizada", mode: buildDashboardSnapshot().mode });
  res.json({ ok: true, config: buildDashboardSnapshot().config });
});

app.post("/api/stop/:jobId", async (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: "job_not_found" });
  }

  const config = getRuntimeConfig();
  const twilioClient = createTwilioClient(config);
  job.status = "stopped";
  job.selectedByRule = "manual-stop";
  for (const truck of job.truckers) {
    truck.decision = "stopped";
    truck.status = "stopped";
    truck.reason = "manual-stop";
    truck.endedAt = nowIso();
    if (!config.demoMode && twilioClient && truck.callSid) {
      try {
        await twilioClient.calls(truck.callSid).update({ status: "completed" });
      } catch (error) {
        emitEvent("warn", {
          message: "Falha ao encerrar chamada",
          callSid: truck.callSid,
          error: error.message,
        });
      }
    }
  }

  broadcastJob(job, "manual-stop");
  res.json({ ok: true, job: normalizeJob(job) });
});

app.post("/api/decision/:jobId/:sessionId", async (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: "job_not_found" });
  }

  const truck = updateTruck(job, req.params.sessionId, {
    status: "answered",
    answeredAt: nowIso(),
    decision: req.body.decision || "listening",
    lastHeard: req.body.text || null,
    score: Number(req.body.score || 0),
  });

  if (!truck) {
    return res.status(404).json({ ok: false, error: "session_not_found" });
  }

  if (req.body.text) {
    truck.transcripts.push({
      at: nowIso(),
      role: "trucker",
      text: req.body.text,
    });
  }

  broadcastJob(job, `manual-decision:${truck.name}`);
  res.json({ ok: true, job: normalizeJob(job) });
});

app.post("/twilio/voice", (req, res) => {
  const { jobId } = { ...req.query, ...req.body };
  const job = getJob(jobId);
  const truck = job?.truckers?.[0];

  if (!job || !truck) {
    const response = new twiml.VoiceResponse();
    response.say("Sessão invalida.");
    response.hangup();
    return res.type("text/xml").send(response.toString());
  }

  truck.status = "answered";
  truck.answeredAt = nowIso();
  truck.callSid = req.body.CallSid || truck.callSid;
  truck.lastHeard = "call-answered";
  truck.decision = "listening";
  truck.reason = null;
  job.currentQuestionIndex = 0;

  broadcastJob(job, `twilio-answered:${truck.name}`);

  return res.type("text/xml").send(
    makeQuestionTwiML({
      job,
      questionIndex: 0,
      introText: "Olá. Vou fazer algumas perguntas rápidas sobre o frete.",
    })
  );
});

app.post("/twilio/answer", (req, res) => {
  const { jobId, step } = { ...req.query, ...req.body };
  const job = getJob(jobId);
  const truck = job?.truckers?.[0];
  const currentStep = Number(step || 0);
  const answerText = String(req.body.SpeechResult || req.body.Digits || "").trim();

  if (!job || !truck) {
    const response = new twiml.VoiceResponse();
    response.say("Sessão invalida.");
    response.hangup();
    return res.type("text/xml").send(response.toString());
  }

  if (answerText) {
    const question = getQuestionForStep(job, currentStep);
    job.answers.push({
      question,
      answer: answerText,
      step: currentStep,
      at: nowIso(),
    });
    truck.transcripts.push({
      at: nowIso(),
      role: "trucker",
      text: answerText,
    });
    truck.lastHeard = answerText;
    broadcastJob(job, `answer:${currentStep}`);
  }

  if (!answerText) {
    return res.type("text/xml").send(
      makeQuestionTwiML({
        job,
        questionIndex: currentStep,
        introText: "Não consegui entender. Vamos repetir.",
      })
    );
  }

  if (isStopAnswer(answerText)) {
    job.status = "completed";
    truck.status = "completed";
    truck.decision = "stopped-by-rule";
    truck.reason = "stop-intent";
    truck.endedAt = nowIso();
    broadcastJob(job, `stop-intent:${truck.name}`);

    const response = new twiml.VoiceResponse();
    response.say(
      {
        voice: "alice",
        language: "pt-BR",
      },
      "Entendido. Vou encerrar a ligação."
    );
    response.hangup();
    return res.type("text/xml").send(response.toString());
  }

  const nextStep = currentStep + 1;
  job.currentQuestionIndex = nextStep;
  const nextQuestion = getQuestionForStep(job, nextStep);

  if (!nextQuestion) {
    job.status = "completed";
    truck.status = "completed";
    truck.decision = "completed";
    truck.reason = "questions-finished";
    truck.endedAt = nowIso();
    broadcastJob(job, `done:${truck.name}`);

    const response = new twiml.VoiceResponse();
    response.say(
      {
        voice: "alice",
        language: "pt-BR",
      },
      "Obrigado. Registrei suas respostas. Até a próxima."
    );
    response.hangup();
    return res.type("text/xml").send(response.toString());
  }

  return res.type("text/xml").send(
    makeQuestionTwiML({
      job,
      questionIndex: nextStep,
      introText: "Perfeito. Vamos para a próxima pergunta.",
    })
  );
});

app.post("/twilio/call-status", (req, res) => {
  const { jobId, sessionId } = { ...req.query, ...req.body };
  const job = getJob(jobId);
  const truck = job?.truckers.find((item) => item.sessionId === sessionId);

  if (job && truck) {
    truck.callSid = req.body.CallSid || truck.callSid;
    truck.status = req.body.CallStatus || truck.status;
    truck.lastHeard = `status:${req.body.CallStatus || "unknown"}`;
    if (req.body.CallStatus === "completed") {
      truck.endedAt = nowIso();
    }
    broadcastJob(job, `call-status:${truck.name}:${truck.status}`);
  }

  res.json({ ok: true });
});

app.post("/twilio/stream-status", (req, res) => {
  const { jobId, sessionId } = { ...req.query, ...req.body };
  const job = getJob(jobId);
  const truck = job?.truckers.find((item) => item.sessionId === sessionId);

  if (job && truck) {
    truck.lastHeard = `stream:${req.body.StreamEvent || "unknown"}`;
    truck.streamSid = req.body.StreamSid || truck.streamSid;
    truck.status = req.body.StreamEvent === "stream-stopped" ? "stream-stopped" : truck.status;
    broadcastJob(job, `stream-status:${truck.name}:${req.body.StreamEvent || "unknown"}`);
  }

  res.json({ ok: true });
});

app.post("/twilio/inbound-audio", (req, res) => {
  res.json({ ok: true });
});

app.get("/api/events", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  res.write("\n");
  state.sseClients.add(res);

  req.on("close", () => {
    state.sseClients.delete(res);
  });
});

wss.on("connection", (socket) => {
  let activeStreamSid = null;

  socket.on("message", (buffer) => {
    let message;
    try {
      message = JSON.parse(buffer.toString("utf8"));
    } catch (error) {
      return;
    }

    if (message.event === "start") {
      const { start, streamSid } = message;
      activeStreamSid = streamSid;
      const sessionId = start?.customParameters?.sessionId;
      const jobId = start?.customParameters?.jobId;
      const truckId = start?.customParameters?.truckId;
      const job = getJob(jobId);
      const truck = job?.truckers.find((item) => item.sessionId === sessionId);

      if (job && truck) {
        truck.streamSid = streamSid;
        truck.status = "streaming";
        truck.lastHeard = "stream-started";
        state.streamSessions.set(streamSid, { jobId, sessionId, truckId });
        broadcastJob(job, `stream-start:${truck.name}`);

        const bridge = createVoiceBridge({
          job,
          truck,
          streamSid,
          twilioWs: socket,
        });

        if (!bridge) {
          emitEvent("warn", {
            message: "Voice bridge unavailable; falling back to no-audio mode",
            streamSid,
          });
        }
      }
      return;
    }

    if (message.event === "media") {
      const session = state.streamSessions.get(message.streamSid);
      if (!session) {
        return;
      }

      const bridge = state.voiceBridges.get(message.streamSid);
      if (bridge && bridge.openAiWs && bridge.openAiWs.readyState === WebSocket.OPEN) {
        sendJson(bridge.openAiWs, {
          type: "input_audio_buffer.append",
          audio: message.media?.payload || "",
        });
      }

      const job = getJob(session.jobId);
      const truck = job?.truckers.find((item) => item.sessionId === session.sessionId);
      if (!job || !truck) {
        return;
      }

      truck.lastHeard = `audio:${message.media?.timestamp || message.sequenceNumber}`;
      truck.score = scoreTruck(truck);
      return;
    }

    if (message.event === "stop") {
      const session = state.streamSessions.get(message.streamSid);
      if (!session) {
        return;
      }

      const job = getJob(session.jobId);
      const truck = job?.truckers.find((item) => item.sessionId === session.sessionId);
      if (job && truck) {
        truck.status = truck.status === "completed" ? truck.status : "stream-stopped";
        truck.endedAt = truck.endedAt || nowIso();
        truck.lastHeard = "stream-stopped";
        broadcastJob(job, `stream-stop:${truck.name}`);
      }

      cleanupVoiceBridge(message.streamSid, "twilio-stop");
    }
  });

  socket.on("close", () => {
    if (activeStreamSid) {
      cleanupVoiceBridge(activeStreamSid, "socket-close");
      state.streamSessions.delete(activeStreamSid);
    }
  });
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url, BASE_URL);
  if (url.pathname === "/twilio/stream") {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
    return;
  }

  socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`Dashboard: ${getPublicBaseUrl()}`);
  console.log(`Mode: ${buildDashboardSnapshot().mode}`);
});
