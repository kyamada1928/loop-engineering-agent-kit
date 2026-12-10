import { extractOpenClawCallbackData, handleOpenClawTelegramCallback, handleOpenClawTelegramMessageReceived, handleOpenClawTelegramPlainText, telegramCallbackAckText } from "../../../../scripts/telegram-response/openclaw-inbound.mjs";
import { handleOpenClawDiscordInteractive } from "../../../../scripts/human-decision-transport/openclaw-discord-inbound.mjs";
import { discordCardCompletion, discordCompletionComponents } from "../../../../scripts/human-decision-transport/card-completion.mjs";
import { renderInteractionAck } from "../../../../scripts/human-decision-transport/discord-presenter.mjs";

const PLUGIN_ID = "agent-kit-telegram-response";
const AGENT_KIT_NAMESPACES = ["ak", "m8", "pv1"];

function resolveRuntimeConfigPath(api, event) {
  const fromEvent = event?.context?.pluginConfig?.runtimeConfigPath;
  if (typeof fromEvent === "string" && fromEvent.length > 0) return fromEvent;
  const direct = api.pluginConfig?.runtimeConfigPath;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const fallback = api.config?.plugins?.entries?.[PLUGIN_ID]?.config?.runtimeConfigPath;
  if (typeof fallback === "string" && fallback.length > 0) return fallback;
  return null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  }
  return null;
}

function inboundKey(replyToId, content) {
  const text = typeof content === "string" ? content.slice(0, 64) : "";
  return `${replyToId}\0${text}`;
}

function eventMessage(event) {
  return event?.message && typeof event.message === "object" ? event.message : {};
}

/**
 * Canonical Telegram callback claim is registerInteractiveHandler (namespace before ':').
 * OpenClaw 2026.7 has no callback_query plugin hook; unmatched callbacks become
 * `callback_data: ...` LLM user_message unless before_dispatch claims them.
 */
export default function register(api) {
  const inFlight = new Map();

  async function processInbound(event, ctx) {
    const runtimeConfigPath = resolveRuntimeConfigPath(api, event);
    if (!runtimeConfigPath) {
      api.logger?.warn?.("agent-kit telegram response config missing");
      return { handled: false, reasonCode: "runtime-config-missing" };
    }
    try {
      const result = await handleOpenClawTelegramMessageReceived({
        event,
        ctx,
        openclawConfig: api.config,
        runtimeConfigPath,
      });
      if (result?.handled) api.logger?.info?.("agent-kit telegram response writeback handled");
      return result ?? { handled: false, reasonCode: "empty-result" };
    } catch {
      api.logger?.warn?.("agent-kit telegram response writeback failed");
      return { handled: false, reasonCode: "handler-exception" };
    }
  }

  async function processCallback(event, ctx) {
    const runtimeConfigPath = resolveRuntimeConfigPath(api, event);
    try {
      return await handleOpenClawTelegramCallback({
        event,
        ctx,
        openclawConfig: api.config,
        runtimeConfigPath: runtimeConfigPath ?? "",
      });
    } catch {
      api.logger?.warn?.("agent-kit telegram action callback failed");
      return { handled: true, reasonCode: "handler-exception" };
    }
  }

  async function processPlainText(event, ctx) {
    const runtimeConfigPath = resolveRuntimeConfigPath(api, event);
    if (!runtimeConfigPath) return { handled: false, reasonCode: "runtime-config-missing" };
    try {
      return await handleOpenClawTelegramPlainText({ event, ctx, openclawConfig: api.config, runtimeConfigPath });
    } catch {
      return { handled: false, reasonCode: "handler-exception" };
    }
  }

  async function processOnce(replyToId, content, event, ctx) {
    const key = inboundKey(replyToId, content);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = processInbound(event, ctx).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  }

  api.on(
    "message_received",
    async (event, ctx) => {
      if (ctx?.channelId !== "telegram") return;
      const replyToId = firstString(
        event?.replyToId,
        event?.replyToMessageId,
        ctx?.replyToId,
        event?.metadata?.replyToId,
        event?.metadata?.replyToMessageId,
      );
      if (!replyToId || typeof event?.content !== "string") return;
      await processOnce(replyToId, event.content, event, ctx);
    },
    { priority: 50 },
  );

  async function interactiveCallbackHandler(context) {
    const runtimeConfigPath = resolveRuntimeConfigPath(api, { context });
    const namespace = firstString(context?.callback?.namespace);
    const data =
      firstString(context?.callback?.data) ??
      (namespace ? `${namespace}:${firstString(context?.callback?.payload) ?? ""}` : null);
    let result;
    try {
      result = await handleOpenClawTelegramCallback({
        event: {
          callbackData: data,
          senderId: firstString(context?.senderId),
          metadata: {
            senderId: firstString(context?.senderId),
            messageId: firstString(context?.callback?.messageId),
          },
        },
        ctx: { channelId: "telegram", senderId: firstString(context?.senderId) },
        openclawConfig: api.config,
        runtimeConfigPath: runtimeConfigPath ?? "",
      });
    } catch {
      api.logger?.warn?.("agent-kit telegram interactive callback failed");
      return { handled: true, reasonCode: "handler-exception" };
    }
    if (result?.reasonCode === "telegram-not-authoritative") {
      api.logger?.info?.("agent-kit telegram interaction result=not-authoritative mutated=false consume=false");
    }
    if (result?.handled && result.result?.result === "approved") {
      await context?.respond?.editMessage?.({
        text: "承認済み\n実装開始要求を受け付けました。",
        buttons: [],
      }).catch?.(() => {});
    } else if (result?.handled && result.result?.result === "declined") {
      await context?.respond?.editMessage?.({ text: "今回は見送りました", buttons: [] }).catch?.(() => {});
    } else if (result?.handled && result.result?.result === "answer-session-created") {
      await context?.respond?.reply?.({ text: "次に送るメッセージ1件をIssueへの補足として登録します。\n有効時間: 5分" }).catch?.(() => {});
    } else if (result?.handled && result.result?.result === "stop-requested") {
      await context?.respond?.editMessage?.({ text: "停止要求を受け付けました\n安全なチェックポイントで停止します", buttons: [] }).catch?.(() => {});
    } else if (result?.handled && result.result?.result === "reanalyzed") {
      await context?.respond?.editMessage?.({
        text: "再分析を受け付けました\n失敗した Write Approval は再利用しません。新しい Write Approval を待ちます。",
        buttons: [],
      }).catch?.(() => {});
    } else if (result?.handled && result.result?.result === "blocked-stopped") {
      await context?.respond?.editMessage?.({
        text: "停止を確認しました\nagent:blocked を維持し、Codex は再起動しません。",
        buttons: [],
      }).catch?.(() => {});
    }
    const ack = telegramCallbackAckText(result);
    if (ack) {
      await context?.respond?.reply?.({ text: ack }).catch?.(() => {});
    }
    const reason = result?.reasonCode ?? result?.result?.result;
    const clearOn = new Set([
      "m8-decision-written",
      "pv1-issue-decision-written",
      "approved",
      "merged",
      "already-merged",
      "declined",
      "reanalyzed",
      "blocked-stopped",
      "already-consumed",
      "already-completed",
      "already-processed",
      "conflicting-decision",
      "expired",
      "replaced",
      "superseded",
      "head-sha-changed",
      "merge-approval-invalidated",
    ]);
    if (result?.handled && clearOn.has(reason) && result.result?.result !== "answer-session-created") {
      await context?.respond?.clearButtons?.().catch?.(() => {});
    }
    return { handled: true };
  }

  async function discordInteractiveHandler(context) {
    let result;
    try {
      // `<stateRoot>/human-decision/authority.json` is the single authority switch (default: Telegram).
      result = await handleOpenClawDiscordInteractive({
        context,
        runtimeConfigPath: resolveRuntimeConfigPath(api, { context }),
        openclawConfig: api.config,
      });
    } catch {
      api.logger?.warn?.("agent-kit discord interactive callback failed");
      result = { ack: "Discord interaction rejected; decision not consumed" };
    }
    api.logger?.info?.(
      `agent-kit discord interaction kind=${discordInteractionShape(context)} result=${result?.result ?? "error"} mutated=${result?.mutated === true}${result?.reasonCode ? ` reason=${result.reasonCode}` : ""}`,
    );
    const ack = renderInteractionAck({
      result,
      context,
      fallback: result?.ack ?? "Discord interaction rejected; decision not consumed",
    });
    const delivered = await sendDiscordEphemeralAck(context?.respond, ack);
    if (!delivered) api.logger?.warn?.("agent-kit discord interaction ack not delivered");
    await completeDiscordCard(context, result);
    return { handled: true };
  }

  async function completeDiscordCard(context, result) {
    let completion = null;
    try {
      completion = discordCardCompletion({ result, context });
    } catch {
      api.logger?.warn?.("agent-kit discord card completion update failed");
      return;
    }
    if (!completion) return;
    if (typeof context?.respond?.editMessage !== "function") {
      api.logger?.warn?.("agent-kit discord card completion unavailable");
      return;
    }
    try {
      // After OpenClaw's deferred update, editMessage edits the interaction's source card.
      await context.respond.editMessage({ components: discordCompletionComponents(completion.text) });
      api.logger?.info?.(`agent-kit discord card completed status=${completion.status}`);
    } catch {
      api.logger?.warn?.("agent-kit discord card completion update failed");
    }
  }

  function discordInteractionShape(context) {
    // Field names and value lengths only; submitted text is never logged.
    const interaction = context?.interaction ?? {};
    if (interaction.kind !== "modal") return "component";
    const fields = Array.isArray(interaction.fields) ? interaction.fields : [];
    const summary = fields
      .map((field) => `${String(field?.name ?? "?").slice(0, 32)}:${(Array.isArray(field?.values) ? field.values : []).map((value) => String(value).length).join("+")}`)
      .join(",");
    return `modal fields=${summary || "none"}`;
  }

  async function sendDiscordEphemeralAck(respond, text) {
    // OpenClaw acknowledges component interactions (deferred message update) before invoking
    // the handler, so respond.reply would edit the source card; followUp posts the ephemeral ack.
    if (typeof respond?.followUp !== "function") return false;
    try {
      await respond.followUp({ text, ephemeral: true });
      return true;
    } catch {
      return false;
    }
  }

  for (const namespace of AGENT_KIT_NAMESPACES) {
    api.registerInteractiveHandler?.({ channel: "telegram", namespace, handler: interactiveCallbackHandler });
    api.registerInteractiveHandler?.({ channel: "discord", namespace, handler: discordInteractiveHandler });
  }

  async function claimInboundTelegram(event, ctx) {
    const message = eventMessage(event);
    const channelId = firstString(ctx?.channelId, event?.channel, message.sourceChannel);
    const callbackData = extractOpenClawCallbackData(event);
    const namespacedCallback =
      callbackData?.startsWith("ak:") || callbackData?.startsWith("m8:") || callbackData?.startsWith("pv1:");
    if (channelId !== "telegram" && !namespacedCallback) return;

    if (namespacedCallback && channelId !== "telegram") {
      // Only Telegram-origin callbacks may reach the Telegram authority path; claim and drop the rest.
      api.logger?.warn?.("agent-kit dropped non-telegram namespaced callback");
      return { handled: true };
    }

    if (namespacedCallback) {
      await processCallback(
        {
          ...event,
          content: firstString(event?.content, event?.body, message.content),
          senderId: firstString(event?.senderId, message.senderId, ctx?.senderId),
        },
        { channelId: "telegram", senderId: firstString(event?.senderId, message.senderId, ctx?.senderId) },
      );
      // Always consume ak/m8/pv1 so OpenClaw never turns them into LLM user_message text.
      return { handled: true };
    }

    const replyToId = firstString(
      event?.replyToId,
      event?.replyToIdFull,
      ctx?.replyToId,
      ctx?.replyToIdFull,
    );
    const content = firstString(event?.body, event?.content, message.content);
    if (!replyToId || !content) {
      const answerResult = await processPlainText({ ...event, content }, { channelId: "telegram", senderId: firstString(event?.senderId, message.senderId, ctx?.senderId) });
      if (answerResult?.handled) return { handled: true };
      return;
    }

    const result = await processOnce(
      replyToId,
      content,
      {
        from: firstString(event?.senderId, ctx?.senderId),
        content,
        replyToId,
        metadata: {
          replyToId,
          replyToIdFull: firstString(event?.replyToIdFull, ctx?.replyToIdFull),
          messageId: firstString(event?.messageId, ctx?.messageId),
          replyToBody: event?.replyToBody ?? ctx?.replyToBody,
          replyToSender: event?.replyToSender ?? ctx?.replyToSender,
        },
      },
      { channelId: "telegram", replyToId },
    );

    // Only claim when M-14 handled the reply (written / reconciled / already-consumed).
    // Normal chats, unknown replies, and untrusted senders fall through to the agent.
    if (result?.handled) return { handled: true };
  }

  api.on("inbound_claim", claimInboundTelegram, { priority: 50 });
  api.on("before_dispatch", claimInboundTelegram, { priority: 50 });

  try {
    api.registerHook?.(
      "message:preprocessed",
      async (event) => {
        const context = event?.context && typeof event.context === "object" ? event.context : {};
        if (context.channelId !== "telegram") return;
        const content = typeof context.body === "string" ? context.body : context.content;
        if (typeof content !== "string") return;
        const replyToId = firstString(context.replyToId, context.ReplyToId, context.replyToMessageId);
        // Fallback path for Gateway builds that only surface reply metadata in preprocessed body.
        if (!replyToId && !/\[Replying to /u.test(content)) return;
        await processOnce(
          replyToId ?? `preprocessed:${content.slice(0, 32)}`,
          content,
          {
            from: context.senderId ?? context.from,
            content,
            replyToId,
            metadata: {
              messageId: context.messageId,
              mediaPath: context.mediaPath,
              mediaType: context.mediaType,
              replyToId,
            },
          },
          { channelId: "telegram", replyToId },
        );
      },
      {
        name: "agent-kit-telegram-response-preprocessed",
        description: "Fallback Telegram reply correlation when typed replyToId is absent",
      },
    );
  } catch {
    api.logger?.warn?.("agent-kit telegram response preprocessed hook registration failed");
  }
}
