const {
  buildQuestionTwiml,
  decodeState,
  getBaseUrl,
  isStopIntent,
  makeTextResponse,
  questionFromState,
} = require("../_utils");

module.exports = async function handler(req, res) {
  const stateToken = String(req.query.state || req.body?.state || "");
  const step = Number(req.query.step || req.body?.step || 0);
  const state = decodeState(stateToken);
  const answerText = String(req.body?.SpeechResult || req.body?.Digits || "").trim();

  if (!state) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Sessão inválida."));
  }

  const question = questionFromState(state, step);
  if (!question) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Pergunta inválida."));
  }

  if (!answerText) {
    const twiml = buildQuestionTwiml({
      baseUrl: getBaseUrl(req),
      stateToken,
      step,
      question,
      introText: "Não consegui entender. Vamos repetir.",
    });

    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(twiml);
  }

  if (isStopIntent(answerText)) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Entendido. Vou encerrar a ligação."));
  }

  const nextStep = step + 1;
  const nextQuestion = questionFromState(state, nextStep);

  if (!nextQuestion) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Obrigado. Registrei suas respostas. Até a próxima."));
  }

  const twiml = buildQuestionTwiml({
    baseUrl: getBaseUrl(req),
    stateToken,
    step: nextStep,
    question: nextQuestion,
    introText: "Perfeito. Vamos para a próxima pergunta.",
  });

  res.setHeader("Content-Type", "text/xml");
  return res.status(200).send(twiml);
};
