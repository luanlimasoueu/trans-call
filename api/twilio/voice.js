const {
  buildQuestionTwiml,
  decodeState,
  getBaseUrl,
  makeTextResponse,
  questionFromState,
} = require("../_utils");

module.exports = async function handler(req, res) {
  const stateToken = String(req.query.state || req.body?.state || "");
  const state = decodeState(stateToken);

  if (!state) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Sessão inválida."));
  }

  const question = questionFromState(state, 0);
  if (!question) {
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).send(makeTextResponse("Nenhuma pergunta foi configurada."));
  }

  const baseUrl = getBaseUrl(req);
  const twiml = buildQuestionTwiml({
    baseUrl,
    stateToken,
    step: 0,
    question,
    introText: "Olá. Vou fazer algumas perguntas rápidas sobre o frete.",
  });

  res.setHeader("Content-Type", "text/xml");
  return res.status(200).send(twiml);
};
