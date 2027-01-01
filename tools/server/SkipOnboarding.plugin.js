"use strict";

/**
 * Local testing switch (not part of upstream TSPS): with
 * `"pluginConfig": { "SkipOnboarding:enabled": true }` in world.local.json, every login skips the
 * first-login screens (display name, character creator, Ironman choice, Tutorial Island), using the
 * same "account:skip-onboarding" event the server's agent MCP login fires.
 */
const ENABLED_CONFIG = "SkipOnboarding:enabled";

module.exports = {
  name: "SkipOnboarding",
  description: "Skips the first-login screens for test accounts.",
  config: {
    [ENABLED_CONFIG]: {
      type: "boolean", label: "Skip first-login screens", default: false,
      help: "New accounts keep their login name and default look, choose no Ironman mode and start at the spawn.",
    },
  },
  register(api) {
    api.onPlayerLogin(({ player }) => {
      if (api.getPluginConfig(ENABLED_CONFIG, false) !== true) return;
      // A tick later, as the agent MCP login does: by then every login hook has marked its screen
      // pending and any screen has mounted, and the event closes it. The character creator opens
      // from its own deferred step and would reappear if this fired during the login.
      api.core.TaskManager.submit(new api.core.CountdownTask(player, 1, () => {
        if (player.isRegistered()) api.emitCustomEvent("account:skip-onboarding", { player });
      }));
    });
  },
};
