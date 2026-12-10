export const MAX_HUMAN_RESPONSE_CHARS = 4000;

export function validateHumanResponseText(value) {
  if (typeof value !== "string") throw new Error("Human response text must be a string");
  const text = value.trim();
  if (text.length === 0) throw new Error("Human response text is empty");
  if (text.length > MAX_HUMAN_RESPONSE_CHARS) throw new Error("Human response text is too long");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new Error("Human response text contains unsupported control characters");
  }
  return text;
}

export function validateInboundTelegramResponse(inbound) {
  if (!inbound || typeof inbound !== "object" || Array.isArray(inbound)) {
    throw new Error("Inbound Telegram response must be an object");
  }
  if (inbound.fromBot === true) throw new Error("Telegram bot/system messages are rejected");
  if (inbound.attachment !== undefined || inbound.photo !== undefined || inbound.file !== undefined || inbound.audio !== undefined) {
    throw new Error("Telegram attachment responses are unsupported");
  }
  if (typeof inbound.replyToMessageId !== "string" || inbound.replyToMessageId.length === 0 || inbound.replyToMessageId.length > 160) {
    throw new Error("Telegram reply message reference is invalid");
  }
  if (/[\r\n\u0000]/u.test(inbound.replyToMessageId)) throw new Error("Telegram reply message reference is invalid");
  return {
    replyToMessageId: inbound.replyToMessageId,
    text: validateHumanResponseText(inbound.text),
  };
}
