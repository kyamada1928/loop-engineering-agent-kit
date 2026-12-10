export function parseTelegramResponseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--")) throw new Error(`Unexpected positional argument: ${String(token)}`);
    if (!["--reply-to-message-id", "--text"].includes(token)) throw new Error(`Unsupported option: ${token}`);
    const name = token === "--reply-to-message-id" ? "replyToMessageId" : "text";
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate option: ${token}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    options[name] = value;
    index += 1;
  }
  if (!options.replyToMessageId) throw new Error("Missing required option: --reply-to-message-id");
  if (options.text === undefined) throw new Error("Missing required option: --text");
  return {
    inbound: {
      replyToMessageId: String(options.replyToMessageId),
      text: String(options.text),
      fromBot: false,
    },
  };
}
