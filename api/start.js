const twilio = require("twilio");
const { encodeState, getBaseUrl, normalizeQuestions } = require("./_utils");

function readBody(req) {
  return req.body && typeof req.body === "object" ? req.body : {};
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }

  const body = readBody(req);
  const destinationPhoneNumber = String(body.destinationPhoneNumber || "").trim();
  const twilioAccountSid = String(body.twilioAccountSid || process.env.TWILIO_ACCOUNT_SID || "").trim();
  const twilioAuthToken = String(body.twilioAuthToken || process.env.TWILIO_AUTH_TOKEN || "").trim();
  const twilioPhoneNumber = String(body.twilioPhoneNumber || process.env.TWILIO_PHONE_NUMBER || "").trim();
  const questions = normalizeQuestions(body.questions);
  const baseUrl = String(body.baseUrl || getBaseUrl(req)).replace(/\/$/, "");

  if (!destinationPhoneNumber || !twilioAccountSid || !twilioAuthToken || !twilioPhoneNumber) {
    return res.status(400).json({
      ok: false,
      error: "missing_required_fields",
      required: ["destinationPhoneNumber", "twilioAccountSid", "twilioAuthToken", "twilioPhoneNumber"],
    });
  }

  const stateToken = encodeState({
    questions,
    destinationPhoneNumber,
    createdAt: new Date().toISOString(),
  });

  const client = twilio(twilioAccountSid, twilioAuthToken);
  const voiceUrl = `${baseUrl}/api/twilio/voice?state=${encodeURIComponent(stateToken)}`;

  try {
    const call = await client.calls.create({
      to: destinationPhoneNumber,
      from: twilioPhoneNumber,
      url: voiceUrl,
      method: "POST",
    });

    return res.status(200).json({
      ok: true,
      callSid: call.sid,
      voiceUrl,
      questions,
      destinationPhoneNumber,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
};
