const { twiml } = require("twilio");

const DEFAULT_QUESTIONS = [
  "Qual o valor do frete que você está pedindo?",
  "Você consegue carregar hoje?",
  "Qual a origem e destino da carga?",
];

function getBaseUrl(req) {
  const forwardedProto = (req.headers["x-forwarded-proto"] || "https").toString().split(",")[0].trim();
  const forwardedHost = (
    req.headers["x-forwarded-host"] ||
    req.headers.host ||
    process.env.PUBLIC_BASE_URL ||
    process.env.BASE_URL ||
    ""
  )
    .toString()
    .split(",")[0]
    .trim();

  if (!forwardedHost) {
    return "http://localhost:3000";
  }

  if (forwardedHost.startsWith("http://") || forwardedHost.startsWith("https://")) {
    return forwardedHost.replace(/\/$/, "");
  }

  return `${forwardedProto}://${forwardedHost}`.replace(/\/$/, "");
}

function normalizeQuestions(input) {
  const questions = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split("\n")
      : DEFAULT_QUESTIONS;

  const cleaned = questions.map((question) => String(question).trim()).filter(Boolean);
  return cleaned.length ? cleaned : [...DEFAULT_QUESTIONS];
}

function encodeState(state) {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

function decodeState(token) {
  if (!token) {
    return null;
  }

  try {
    const raw = Buffer.from(String(token), "base64url").toString("utf8");
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function isStopIntent(text) {
  const normalized = String(text || "").toLowerCase();
  return (
    normalized.includes("parar") ||
    normalized.includes("encerra") ||
    normalized.includes("sem interesse") ||
    normalized.includes("não quero") ||
    normalized.includes("nao quero")
  );
}

function questionFromState(state, step) {
  const questions = Array.isArray(state?.questions) ? state.questions : [];
  return questions[Number(step) || 0] || null;
}

function buildQuestionTwiml({ baseUrl, stateToken, step, question, introText }) {
  const response = new twiml.VoiceResponse();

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
    action: `${baseUrl}/api/twilio/answer?state=${encodeURIComponent(stateToken)}&step=${step}`,
    method: "POST",
    actionOnEmptyResult: true,
  });

  gather.say(
    {
      voice: "alice",
      language: "pt-BR",
    },
    `Pergunta ${Number(step) + 1}. ${question}`
  );

  return response.toString();
}

function makeTextResponse(text) {
  const response = new twiml.VoiceResponse();
  response.say(
    {
      voice: "alice",
      language: "pt-BR",
    },
    text
  );
  response.hangup();
  return response.toString();
}

module.exports = {
  DEFAULT_QUESTIONS,
  buildQuestionTwiml,
  decodeState,
  encodeState,
  getBaseUrl,
  isStopIntent,
  makeTextResponse,
  normalizeQuestions,
  questionFromState,
};
