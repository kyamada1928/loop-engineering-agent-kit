/**
 * OpenClaw Discord interactive-handler adapter.
 * Resolves the shared Human Decision authority on every interaction:
 * - authority != discord → SHADOW / NOT_AUTHORITATIVE without reading the ledger
 * - authority == discord → fail-closed authoritative consume via the canonical ledger
 */

import { readRuntimeConfig } from "../telegram-response/openclaw-inbound.mjs";
import { loadRegistry } from "../fleet-registry/registry.mjs";
import { deliverTelegramNotification } from "../telegram-notify/delivery.mjs";
import { sendTelegramViaOpenClaw } from "../telegram-notify/transport.mjs";
import { readHumanDecisionAuthority } from "./authority-config.mjs";
import { DEFAULT_IDEA_FOUNDRY_REPO_KEY, handleDiscordAuthoritativeInteraction } from "./discord-authority.mjs";
import { processIdeaFoundryDecisionCallback } from "./idea-foundry-ingress.mjs";
import { handleDiscordInteraction } from "./ingress.mjs";

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

export function discordCallbackDataFromContext(context) {
  const interaction = context?.interaction ?? {};
  const namespace = firstString(interaction.namespace, context?.callback?.namespace);
  const payload = firstString(interaction.payload, context?.callback?.payload);
  return (
    firstString(interaction.data, context?.callback?.data)
    ?? (namespace ? `${namespace}:${payload ?? ""}` : null)
  );
}

/**
 * @param {object} options
 * @param {object} options.context OpenClaw Discord interactive context
 * @param {string|null} [options.runtimeConfigPath] kit runtime config (authority switch)
 * @param {function} [options.readConfig] runtime config reader (tests)
 * @param {function} [options.loadFleetRegistry] Fleet registry loader (tests)
 * @param {object} [options.consumeOptions] canonical processor overrides (tests)
 * @param {object} [options.openclawConfig] OpenClaw config (`integrations.ideaFoundryM8`)
 * @param {function} [options.ideaFoundry] idea-foundry ingress override (tests)
 */
export async function handleOpenClawDiscordInteractive(options) {
  const context = options.context;
  const authority = readHumanDecisionAuthority(options.runtimeConfigPath, options.readConfig ?? readRuntimeConfig);
  if (!authority.ok) {
    return {
      handled: true,
      result: "rejected",
      reasonCode: authority.reasonCode,
      mutated: false,
      consumed: false,
      ack: "Human Decision authority configuration is invalid — decision not consumed",
    };
  }
  if (authority.authorityTransport !== "discord") {
    return handleDiscordInteraction({
      callbackData: discordCallbackDataFromContext(context),
      interactionId: firstString(context?.interactionId, context?.interaction?.id),
      messageId: firstString(context?.interaction?.messageId),
      channelId: firstString(context?.conversationId),
      authorityConfig: { authorityTransport: authority.authorityTransport },
    });
  }
  let registry;
  try {
    registry = await (options.loadFleetRegistry ?? (() => loadRegistry({ registryPath: authority.runtimeConfig?.fleetRegistryPath })))();
  } catch {
    return { handled: true, result: "rejected", reasonCode: "fleet-registry-invalid", mutated: false, consumed: false, ack: "Rejected (fleet-registry-invalid) — decision not consumed" };
  }
  const stateRoot = authority.runtimeConfig.stateRoot;
  const ideaFoundryConfig = options.openclawConfig?.integrations?.ideaFoundryM8 ?? options.openclawConfig?.ideaFoundryM8;
  return handleDiscordAuthoritativeInteraction({
    context,
    authority,
    stateRoot,
    registry,
    consume: options.consume,
    ideaFoundryRepoKey: typeof ideaFoundryConfig?.discordRepoKey === "string" ? ideaFoundryConfig.discordRepoKey : DEFAULT_IDEA_FOUNDRY_REPO_KEY,
    ideaFoundry:
      options.ideaFoundry
      ?? ((input) => processIdeaFoundryDecisionCallback({ ...input, transport: "discord", config: options.openclawConfig, kitStateRoot: stateRoot })),
    consumeOptions: options.consumeOptions ?? {
      // Replacement approvals are minted in the canonical ledger; the Discord reconcile then delivers them.
      deliver: async (payload) =>
        deliverTelegramNotification({
          stateRoot,
          event: payload.event,
          resend: Boolean(payload.resend),
          send: (message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions }),
        }),
    },
  });
}
