self:
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.agent-memory;
  pkg = cfg.package;
  targetEnableType = lib.types.either lib.types.bool (lib.types.enum [ "auto" ]);
  targetProfileType = lib.types.enum [
    "full"
    "compact"
  ];

  hasEmbeddedCredentials =
    builtins.match "^https?://[^/@]+@.*" cfg.backup.repo != null
    || builtins.match "^[a-zA-Z][a-zA-Z0-9+.-]*://[^/@]*:[^/@]+@.*" cfg.backup.repo != null;

  almaPluginEnabled = cfg.lifelog.enable && cfg.lifelog.almaPlugin.enable;
  almaDirTrimmed = lib.removeSuffix "/" cfg.targets.alma.dir;
  almaPluginXdgRel =
    if lib.hasPrefix "~/.config/" almaDirTrimmed then
      "${lib.removePrefix "~/.config/" almaDirTrimmed}/plugins/lifelog-context"
    else if lib.hasPrefix "${config.xdg.configHome}/" almaDirTrimmed then
      "${lib.removePrefix "${config.xdg.configHome}/" almaDirTrimmed}/plugins/lifelog-context"
    else
      null;
  almaPluginHomeRel =
    if almaPluginXdgRel != null then
      null
    else if lib.hasPrefix "~/" almaDirTrimmed then
      "${lib.removePrefix "~/" almaDirTrimmed}/plugins/lifelog-context"
    else if lib.hasPrefix "${config.home.homeDirectory}/" almaDirTrimmed then
      "${lib.removePrefix "${config.home.homeDirectory}/" almaDirTrimmed}/plugins/lifelog-context"
    else
      null;
  almaPluginManifest =
    let
      baseManifest = builtins.fromJSON (
        builtins.readFile "${self}/extensions/alma-lifelog-context/manifest.json"
      );
      props = baseManifest.contributes.configuration.properties;
    in
    builtins.toJSON (
      baseManifest
      // {
        contributes = baseManifest.contributes // {
          configuration = baseManifest.contributes.configuration // {
            properties = props // {
              "lifelogContext.includeBrowserDomains" = props."lifelogContext.includeBrowserDomains" // {
                default = cfg.lifelog.almaPlugin.includeBrowserDomains;
              };
              "lifelogContext.throttleMinutes" = props."lifelogContext.throttleMinutes" // {
                default = cfg.lifelog.almaPlugin.throttleMinutes;
              };
              "lifelogContext.dbPath" = props."lifelogContext.dbPath" // {
                default = "${lib.removeSuffix "/" cfg.dataDir}/lifelog.sqlite";
              };
            };
          };
        };
      }
    );

  configJson = builtins.toJSON {
    dataDir = cfg.dataDir;
    apiUrl = cfg.apiUrl;
    apiKeyFile = cfg.apiKeyFile;
    language = cfg.language;
    dreaming = {
      apiUrl = cfg.dreaming.apiUrl;
      apiKeyFile = cfg.dreaming.apiKeyFile;
      model = cfg.dreaming.model;
      lookbackHours = cfg.dreaming.lookbackHours;
      maxMemoryChars = cfg.dreaming.maxMemoryChars;
      maxIndexChars = cfg.dreaming.maxIndexChars;
    };
    recentConversations = {
      enabled = cfg.recentConversations.enabled;
      maxSessions = cfg.recentConversations.maxSessions;
      maxMsgChars = cfg.recentConversations.maxMsgChars;
      maxMsgsPerSession = cfg.recentConversations.maxMsgsPerSession;
      maxTotalChars = cfg.recentConversations.maxTotalChars;
      filterNoise = cfg.recentConversations.filterNoise;
    };
    explicitMemories = {
      enabled = cfg.explicitMemories.enabled;
      maxTotalChars = cfg.explicitMemories.maxTotalChars;
      maxEntryChars = cfg.explicitMemories.maxEntryChars;
    };
    recommender = {
      enabled = cfg.recommender.enabled;
      mode = cfg.recommender.mode;
      apiUrl = cfg.recommender.apiUrl;
      apiKeyFile = cfg.recommender.apiKeyFile;
      model = cfg.recommender.model;
      l1FallbackThreshold = cfg.recommender.l1FallbackThreshold;
      timeoutMs = cfg.recommender.timeoutMs;
      maxSelected = cfg.recommender.maxSelected;
      neighborTurns = cfg.recommender.neighborTurns;
      neighborMaxChars = cfg.recommender.neighborMaxChars;
    };
    privacy = {
      stripPrivateTags = cfg.privacy.stripPrivateTags;
      excludedProjects = cfg.privacy.excludedProjects;
    };
    backup = {
      dir = cfg.backup.dir;
      keep = cfg.backup.keep;
    };
    lifelog = {
      enable = cfg.lifelog.enable;
      backup = cfg.lifelog.backup;
      xiaomi = {
        enable = cfg.lifelog.xiaomi.enable;
        region = cfg.lifelog.xiaomi.region;
        credentialsFile = cfg.lifelog.xiaomi.credentialsFile;
        startDate = cfg.lifelog.xiaomi.startDate;
        interval = cfg.lifelog.xiaomi.interval;
      };
      appleHealth = {
        enable = cfg.lifelog.appleHealth.enable;
        ingest = {
          enable = cfg.lifelog.appleHealth.ingest.enable;
          host = cfg.lifelog.appleHealth.ingest.host;
          port = cfg.lifelog.appleHealth.ingest.port;
          tokenFile = cfg.lifelog.appleHealth.ingest.tokenFile;
        };
      };
      desktop = {
        enable = cfg.lifelog.desktop.enable;
        backend = cfg.lifelog.desktop.backend;
        idleTimeoutSeconds = cfg.lifelog.desktop.idleTimeoutSeconds;
        pollIntervalSeconds = cfg.lifelog.desktop.pollIntervalSeconds;
        flushIntervalSeconds = cfg.lifelog.desktop.flushIntervalSeconds;
        recordWindowTitle = cfg.lifelog.desktop.recordWindowTitle;
        maxTitleChars = cfg.lifelog.desktop.maxTitleChars;
        redactTitlePatterns = cfg.lifelog.desktop.redactTitlePatterns;
        excludeApps = cfg.lifelog.desktop.excludeApps;
      };
      browser = {
        enable = cfg.lifelog.browser.enable;
        stripQuery = cfg.lifelog.browser.stripQuery;
        excludeDomains = cfg.lifelog.browser.excludeDomains;
        profiles = cfg.lifelog.browser.profiles;
        interval = cfg.lifelog.browser.interval;
      };
    };
    sources = {
      alma = {
        enable = cfg.sources.alma.enable;
        dbPath = cfg.sources.alma.dbPath;
      };
      obelisk = {
        enable = cfg.sources.obelisk.enable;
        dbPath = cfg.sources.obelisk.dbPath;
      };
      antigravity = {
        enable = cfg.sources.antigravity.enable;
        brainDir = cfg.sources.antigravity.brainDir;
      };
      claude = {
        enable = cfg.sources.claude.enable;
        projectsDir = cfg.sources.claude.projectsDir;
      };
      codex = {
        enable = cfg.sources.codex.enable;
        sessionsDir = cfg.sources.codex.sessionsDir;
      };
      cursor = {
        enable = cfg.sources.cursor.enable;
        storageDir = cfg.sources.cursor.storageDir;
      };
    };
    targets = {
      alma = {
        enable = cfg.targets.alma.enable;
        dir = cfg.targets.alma.dir;
        memoryFile = cfg.targets.alma.memoryFile;
        mcpServerName = cfg.targets.alma.mcpServerName;
        apiUrl = cfg.targets.alma.apiUrl;
        autoRetrieve = cfg.targets.alma.autoRetrieve;
        maxRetrievedMemories = cfg.targets.alma.maxRetrievedMemories;
        profile = cfg.targets.alma.profile;
        maxBytes = cfg.targets.alma.maxBytes;
      };
      pi = {
        enable = cfg.targets.pi.enable;
        dir = cfg.targets.pi.dir;
        agentsFile = cfg.targets.pi.agentsFile;
        profile = cfg.targets.pi.profile;
        maxBytes = cfg.targets.pi.maxBytes;
      };
      antigravity = {
        enable = cfg.targets.antigravity.enable;
        geminiFile = cfg.targets.antigravity.geminiFile;
        mcpConfigPath = cfg.targets.antigravity.mcpConfigPath;
        mcpServerName = cfg.targets.antigravity.mcpServerName;
        profile = cfg.targets.antigravity.profile;
        maxBytes = cfg.targets.antigravity.maxBytes;
      };
      claude = {
        enable = cfg.targets.claude.enable;
        dir = cfg.targets.claude.dir;
        claudeFile = cfg.targets.claude.claudeFile;
        mcpConfigPath = cfg.targets.claude.mcpConfigPath;
        mcpServerName = cfg.targets.claude.mcpServerName;
        injectPrompt = cfg.targets.claude.injectPrompt;
        profile = cfg.targets.claude.profile;
        maxBytes = cfg.targets.claude.maxBytes;
      };
      codex = {
        enable = cfg.targets.codex.enable;
        dir = cfg.targets.codex.dir;
        agentsFile = cfg.targets.codex.agentsFile;
        configPath = cfg.targets.codex.configPath;
        mcpServerName = cfg.targets.codex.mcpServerName;
        injectPrompt = cfg.targets.codex.injectPrompt;
        profile = cfg.targets.codex.profile;
        maxBytes = cfg.targets.codex.maxBytes;
      };
      cursor = {
        enable = cfg.targets.cursor.enable;
        dir = cfg.targets.cursor.dir;
        rulesFile = cfg.targets.cursor.rulesFile;
        mcpConfigPath = cfg.targets.cursor.mcpConfigPath;
        mcpServerName = cfg.targets.cursor.mcpServerName;
        injectPrompt = cfg.targets.cursor.injectPrompt;
        profile = cfg.targets.cursor.profile;
        maxBytes = cfg.targets.cursor.maxBytes;
      };
    };
  };
in
{
  imports = [
    (lib.mkRemovedOptionModule [ "programs" "agent-memory" "apiKey" ] ''
      Plaintext API keys must not be serialized into the world-readable /nix/store.
      Use `programs.agent-memory.apiKeyFile` to load the key from a runtime file,
      or `programs.agent-memory.environmentFile` to inject `AGENT_MEMORY_API_KEY`
      into the systemd user services (e.g. via sops-nix or agenix).
    '')
  ];

  options.programs.agent-memory = {
    enable = lib.mkEnableOption "unified cross-agent memory (L2 SQLite + Dreaming v3 + Recommender)";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.agent-memory;
      description = "The agent-memory package to install.";
    };

    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.stateHome}/agent-memory";
      defaultText = lib.literalExpression ''"${config.xdg.stateHome}/agent-memory"'';
      description = "Directory storing archive.sqlite and Git-versioned L0/L1 markdown.";
    };

    apiUrl = lib.mkOption {
      type = lib.types.str;
      default = "https://api.openai.com/v1/chat/completions";
      description = "OpenAI-compatible chat completions endpoint (e.g. OpenAI, OpenRouter, Ollama, or a local gateway).";
    };

    apiKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional runtime file path containing the bearer token for the chat completions endpoint (e.g. from sops-nix or agenix; falls back to AGENT_MEMORY_API_KEY / OPENAI_API_KEY).";
    };

    language = lib.mkOption {
      type = lib.types.str;
      default = "zh";
      description = "Output language for Dreaming prompts, Recommender prompts/headers, and injected target memory headers (e.g. \"zh\", \"en\", or any BCP-47 language tag like \"ja\" or \"fr\").";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional systemd EnvironmentFile path (e.g. from sops-nix or agenix) injected into the agent-memory-archive and agent-memory-dream user services.";
    };

    archiveInterval = lib.mkOption {
      type = lib.types.str;
      default = "*:0/15";
      description = "systemd OnCalendar schedule for zero-LLM L2 archive collection (Linux).";
    };

    launchd = {
      archiveStartInterval = lib.mkOption {
        type = lib.types.int;
        default = 900;
        description = "macOS launchd StartInterval (in seconds) for zero-LLM L2 archive collection.";
      };
      dreamStartCalendarInterval = lib.mkOption {
        type = lib.types.listOf (lib.types.attrsOf lib.types.int);
        default = [
          {
            Hour = 4;
            Minute = 0;
          }
          {
            Hour = 12;
            Minute = 0;
          }
          {
            Hour = 20;
            Minute = 0;
          }
        ];
        description = "macOS launchd StartCalendarInterval entries for offline Dreaming v3 synthesis.";
      };
    };

    dreaming = {
      apiUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional endpoint override for Dreaming synthesis; inherits top-level apiUrl when null.";
      };
      apiKeyFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional runtime API key file override for Dreaming synthesis; inherits top-level apiKeyFile when null.";
      };
      model = lib.mkOption {
        type = lib.types.str;
        default = "gpt-4o-mini";
      };
      interval = lib.mkOption {
        type = lib.types.str;
        default = "*-*-* 04,12,20:00:00";
        description = "systemd OnCalendar schedule for offline Dreaming v3 synthesis.";
      };
      lookbackHours = lib.mkOption {
        type = lib.types.int;
        default = 72;
      };
      maxMemoryChars = lib.mkOption {
        type = lib.types.int;
        default = 2000;
      };
      maxIndexChars = lib.mkOption {
        type = lib.types.int;
        default = 1600;
      };
    };

    recentConversations = {
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Inject recent user-only conversation excerpts (ChatGPT Dreaming V3 style) into full-profile prompt memory and keep RECENT.md updated for L2 lookup.";
      };
      maxSessions = lib.mkOption {
        type = lib.types.int;
        default = 40;
      };
      maxMsgChars = lib.mkOption {
        type = lib.types.int;
        default = 220;
      };
      maxMsgsPerSession = lib.mkOption {
        type = lib.types.int;
        default = 5;
      };
      maxTotalChars = lib.mkOption {
        type = lib.types.int;
        default = 4500;
      };
      filterNoise = lib.mkOption {
        type = lib.types.bool;
        default = true;
      };
    };

    explicitMemories = {
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Inject active explicit pinned memories into shared prompt memory.";
      };
      maxTotalChars = lib.mkOption {
        type = lib.types.int;
        default = 3000;
        description = "Maximum total characters for the injected pinned explicit memories section.";
      };
      maxEntryChars = lib.mkOption {
        type = lib.types.int;
        default = 500;
        description = "Maximum characters per explicit memory entry when injected into targets.";
      };
    };

    recommender = {
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
      };
      mode = lib.mkOption {
        type = lib.types.enum [
          "auto"
          "llm"
          "heuristic"
          "off"
        ];
        default = "auto";
      };
      apiUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional endpoint override for Recommender (/systemone, /v1beta/decisions, /decisions, or /chat/completions); inherits top-level apiUrl when null. Protocol is auto-detected from URL path, and loopback URLs require no API key.";
      };
      apiKeyFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional runtime API key file override for Recommender; inherits top-level apiKeyFile when null (non-loopback /v1beta/decisions also checks GEMINI_API_KEY / GOOGLE_API_KEY).";
      };
      model = lib.mkOption {
        type = lib.types.str;
        default = "gpt-4o-mini";
      };
      l1FallbackThreshold = lib.mkOption {
        type = lib.types.int;
        default = 2;
        description = "Trigger L1 INDEX.md semantic fallback via the decision model when FTS5 unique candidate count is below this threshold.";
      };
      timeoutMs = lib.mkOption {
        type = lib.types.int;
        default = 4500;
      };
      maxSelected = lib.mkOption {
        type = lib.types.int;
        default = 3;
      };
      neighborTurns = lib.mkOption {
        type = lib.types.int;
        default = 0;
        description = "Number of adjacent turns (±N) to include before and after each matched conversation turn during retrieval (0 disables expansion).";
      };
      neighborMaxChars = lib.mkOption {
        type = lib.types.int;
        default = 800;
        description = "Per-hit character budget for expanded neighbor turn context.";
      };
    };

    privacy = {
      stripPrivateTags = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Strip inline <private>...</private> blocks before archiving, searching, or calling external LLMs.";
      };
      excludedProjects = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "List of project paths or glob patterns excluded from archiving, federated queries, Dreaming, and Recommender.";
      };
    };

    sources = {
      alma = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        dbPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.config/alma/chat_threads.db";
        };
      };
      obelisk = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        dbPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.obelisk/obelisk.sqlite";
        };
      };
      antigravity = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        brainDir = lib.mkOption {
          type = lib.types.str;
          default = "~/.gemini/antigravity-cli/brain";
        };
      };
      claude = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        projectsDir = lib.mkOption {
          type = lib.types.str;
          default = "~/.claude/projects";
        };
      };
      codex = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        sessionsDir = lib.mkOption {
          type = lib.types.str;
          default = "~/.codex/sessions";
        };
      };
      cursor = {
        enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        storageDir = lib.mkOption {
          type = lib.types.str;
          default =
            if pkgs.stdenv.hostPlatform.isDarwin then
              "~/Library/Application Support/Cursor/User"
            else
              "~/.config/Cursor/User";
        };
      };
    };

    targets = {
      alma = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = "auto";
          description = ''Target integration mode: "auto" (only when agent directory exists), true (always create), or false (disabled).'';
        };
        dir = lib.mkOption {
          type = lib.types.str;
          default = "~/.config/alma";
        };
        memoryFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.config/alma/MEMORY.md";
        };
        mcpServerName = lib.mkOption {
          type = lib.types.str;
          default = "agent-memory";
        };
        apiUrl = lib.mkOption {
          type = lib.types.str;
          default = "http://127.0.0.1:23001";
        };
        autoRetrieve = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        maxRetrievedMemories = lib.mkOption {
          type = lib.types.int;
          default = 5;
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "full";
          description = ''Prompt injection profile: "full" (explicit + L0 + L1 Index + Recent Conversations) or "compact" (explicit + L0 + L1 Index pointer only).'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 12288;
          description = "Maximum UTF-8 byte budget for the injected marker block in Alma MEMORY.md.";
        };
      };
      pi = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = "auto";
          description = ''Target integration mode: "auto" (only when agent directory exists), true (always create), or false (disabled).'';
        };
        dir = lib.mkOption {
          type = lib.types.str;
          default = "~/.pi/agent";
        };
        agentsFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.pi/agent/AGENTS.md";
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "compact";
          description = ''Prompt injection profile: "compact" (default, omits Recent Conversations body) or "full".'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 10240;
          description = "Maximum UTF-8 byte budget for the injected marker block in Pi AGENTS.md.";
        };
      };
      antigravity = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = "auto";
          description = ''Target integration mode: "auto" (only when agent directory exists), true (always create), or false (disabled).'';
        };
        geminiFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.gemini/GEMINI.md";
        };
        mcpConfigPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.gemini/config/mcp_config.json";
        };
        mcpServerName = lib.mkOption {
          type = lib.types.str;
          default = "agent-memory";
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "compact";
          description = ''Prompt injection profile: "compact" (default, omits Recent Conversations body) or "full".'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 10240;
          description = "Maximum UTF-8 byte budget for the injected marker block in Antigravity GEMINI.md (safely below the ~23.7 KB host truncation wall).";
        };
      };
      claude = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = false;
          description = ''Target integration mode: false (disabled by default), "auto" (only when agent directory exists), or true (always create).'';
        };
        dir = lib.mkOption {
          type = lib.types.str;
          default = "~/.claude";
        };
        claudeFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.claude/CLAUDE.md";
        };
        mcpConfigPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.claude.json";
        };
        mcpServerName = lib.mkOption {
          type = lib.types.str;
          default = "agent-memory";
        };
        injectPrompt = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "compact";
          description = ''Prompt injection profile: "compact" (default, omits Recent Conversations body) or "full".'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 10240;
          description = "Maximum UTF-8 byte budget for the injected marker block in Claude CLAUDE.md.";
        };
      };
      codex = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = false;
          description = ''Target integration mode: false (disabled by default), "auto" (only when agent directory exists), or true (always create).'';
        };
        dir = lib.mkOption {
          type = lib.types.str;
          default = "~/.codex";
        };
        agentsFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.codex/AGENTS.md";
        };
        configPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.codex/config.toml";
        };
        mcpServerName = lib.mkOption {
          type = lib.types.str;
          default = "agent-memory";
        };
        injectPrompt = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "compact";
          description = ''Prompt injection profile: "compact" (default, omits Recent Conversations body) or "full".'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 10240;
          description = "Maximum UTF-8 byte budget for the injected marker block in Codex AGENTS.md.";
        };
      };
      cursor = {
        enable = lib.mkOption {
          type = targetEnableType;
          default = false;
          description = ''Target integration mode: false (disabled by default), "auto" (only when agent directory exists), or true (always create).'';
        };
        dir = lib.mkOption {
          type = lib.types.str;
          default = "~/.cursor";
        };
        rulesFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.cursor/rules/agent-memory.mdc";
        };
        mcpConfigPath = lib.mkOption {
          type = lib.types.str;
          default = "~/.cursor/mcp.json";
        };
        mcpServerName = lib.mkOption {
          type = lib.types.str;
          default = "agent-memory";
        };
        injectPrompt = lib.mkOption {
          type = lib.types.bool;
          default = true;
        };
        profile = lib.mkOption {
          type = targetProfileType;
          default = "compact";
          description = ''Prompt injection profile: "compact" (default, omits Recent Conversations body) or "full".'';
        };
        maxBytes = lib.mkOption {
          type = lib.types.int;
          default = 10240;
          description = "Maximum UTF-8 byte budget for the injected marker block in Cursor rules.";
        };
      };
    };

    backup = {
      enable = lib.mkEnableOption "periodic hot backup of agent-memory SQLite archive and Markdown state";

      dir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional directory for local snapshots created by `agent-memory backup` (defaults to `<dataDir>/backups` when null).";
      };

      keep = lib.mkOption {
        type = lib.types.nullOr lib.types.ints.positive;
        default = null;
        description = "Optional maximum number of local snapshots retained by `agent-memory backup run` (unlimited when null).";
      };

      package = lib.mkOption {
        type = lib.types.package;
        default = self.packages.${pkgs.stdenv.hostPlatform.system}.agent-memory-backup;
        description = "The agent-memory-backup package to install.";
      };

      repo = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "Git repository URL used to store agent-memory backups (e.g. git@github.com:user/backup.git).";
      };

      subdir = lib.mkOption {
        type = lib.types.str;
        default = "agent-memory";
        description = "Target subdirectory inside the backup Git repository. Only this subdirectory is synced; sibling directories are never modified.";
      };

      branch = lib.mkOption {
        type = lib.types.str;
        default = "main";
        description = "Git branch used by agent-memory-backup.";
      };

      calendar = lib.mkOption {
        type = lib.types.str;
        default = "daily";
        description = "systemd OnCalendar schedule for agent-memory-backup.";
      };

      randomizedDelaySec = lib.mkOption {
        type = lib.types.str;
        default = "10min";
        description = "systemd RandomizedDelaySec for agent-memory-backup.";
      };

      launchdStartCalendarInterval = lib.mkOption {
        type = lib.types.listOf (lib.types.attrsOf lib.types.int);
        default = [
          {
            Hour = 3;
            Minute = 0;
          }
        ];
        description = "macOS launchd StartCalendarInterval entries for periodic agent-memory-backup.";
      };

      launchd = {
        standardOutPath = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional path for the macOS launchd agent StandardOutPath log file.";
        };

        standardErrorPath = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional path for the macOS launchd agent StandardErrorPath log file.";
        };
      };

      cacheDir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional override for AGENT_MEMORY_BACKUP_CACHE (defaults to ~/.cache/agent-memory-backup).";
      };
    };

    lifelog = {
      enable = lib.mkEnableOption "isolated personal lifelog database (<dataDir>/lifelog.sqlite)";

      backup = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Include lifelog.sqlite in local and Git zstd backups (credentials are never backed up).";
      };

      xiaomi = {
        enable = lib.mkEnableOption "Xiaomi Mi Fitness cloud health sync (sleep, HR, SpO2, stress, HRV, steps, workouts)";
        region = lib.mkOption {
          type = lib.types.str;
          default = "cn";
          description = "Xiaomi cloud region (default: cn).";
        };
        credentialsFile = lib.mkOption {
          type = lib.types.str;
          default = "~/.config/agent-memory/lifelog-xiaomi-auth.json";
          description = "Path to 0600 JSON credentials file populated by `agent-memory lifelog xiaomi-login` (outside dataDir, never backed up).";
        };
        startDate = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional initial backfill date (YYYY-MM-DD) for first Xiaomi sync.";
        };
        interval = lib.mkOption {
          type = lib.types.str;
          default = "*-*-* 09,14,22:00:00";
          description = "systemd OnCalendar schedule for Xiaomi health sync.";
        };
      };

      appleHealth = {
        enable = lib.mkEnableOption "Apple Health / Apple Watch lifelog ingestion";
        ingest = {
          enable = lib.mkEnableOption "local/LAN HTTP ingest server for Health Auto Export / iOS Shortcuts";
          host = lib.mkOption {
            type = lib.types.str;
            default = "127.0.0.1";
            description = "Listen address for the Apple Health HTTP ingest server.";
          };
          port = lib.mkOption {
            type = lib.types.port;
            default = 18790;
            description = "Listen port for the Apple Health HTTP ingest server.";
          };
          tokenFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Path to a chmod 600 file containing the Bearer token required by POST /ingest.";
          };
        };
      };

      desktop = {
        enable = lib.mkEnableOption "cross-platform foreground app & idle/lock session tracker (no keystroke/mouse logging)";
        backend = lib.mkOption {
          type = lib.types.enum [
            "auto"
            "wayland-wlr"
            "kde-wayland"
            "gnome-wayland"
            "x11"
            "macos"
            "windows"
          ];
          default = "auto";
          description = "Desktop session tracker backend (auto detects Wayland wlroots, KDE Plasma Wayland, GNOME Wayland, X11, macOS, or Windows).";
        };
        idleTimeoutSeconds = lib.mkOption {
          type = lib.types.ints.positive;
          default = 300;
          description = "Idle threshold in seconds before recording idle state.";
        };
        pollIntervalSeconds = lib.mkOption {
          type = lib.types.ints.positive;
          default = 5;
          description = "Polling interval in seconds for polling-based backends (X11, GNOME Wayland, macOS, Windows, or CLI fallback).";
        };
        flushIntervalSeconds = lib.mkOption {
          type = lib.types.ints.positive;
          default = 30;
          description = "Periodic flush interval in seconds to lifelog.sqlite.";
        };
        recordWindowTitle = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Whether to store truncated/sanitized window titles alongside app_id.";
        };
        maxTitleChars = lib.mkOption {
          type = lib.types.ints.positive;
          default = 120;
          description = "Maximum stored characters per window title.";
        };
        redactTitlePatterns = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "Regex patterns; matching window titles are replaced with [redacted].";
        };
        excludeApps = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "List of Wayland app_id values excluded from desktop_sessions.";
        };
      };

      browser = {
        enable = lib.mkEnableOption "read-only incremental browser history collector (Chrome, Chromium, Brave, Edge, Vivaldi, Arc, BrowserOS, Firefox, Zen, Safari)";
        stripQuery = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Strip URL query strings and fragments before storing browser visits.";
        };
        excludeDomains = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "Domains (and their subdomains) excluded from browser history collection.";
        };
        profiles = lib.mkOption {
          type = lib.types.nullOr (lib.types.listOf lib.types.attrs);
          default = null;
          description = "Optional explicit browser profile list ({ kind, browser, profile, path }); null auto-discovers local profiles.";
        };
        interval = lib.mkOption {
          type = lib.types.str;
          default = "*-*-* 00/2:15:00";
          description = "systemd OnCalendar schedule for browser history sync.";
        };
      };

      almaPlugin = {
        enable = lib.mkEnableOption "Alma live lifelog context plugin (attaches a concise 1-line summary via chat.message.willSend without modifying systemPrompt)";
        includeBrowserDomains = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Include top 3 clean website domains (no URLs/paths) when browser activity is present in the last 30 minutes.";
        };
        throttleMinutes = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 10;
          description = "Skip re-injecting an unchanged summary in the same thread within this many minutes (0 disables throttling).";
        };
      };
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      assertions = [
        {
          assertion =
            !(cfg.lifelog.enable && cfg.lifelog.appleHealth.enable && cfg.lifelog.appleHealth.ingest.enable)
            || cfg.lifelog.appleHealth.ingest.tokenFile != null;
          message = "programs.agent-memory.lifelog.appleHealth.ingest.tokenFile must be set when Apple Health HTTP ingest is enabled.";
        }
        {
          assertion = !almaPluginEnabled || almaPluginXdgRel != null || almaPluginHomeRel != null;
          message = "programs.agent-memory.targets.alma.dir must be under ~/, xdg.configHome, or home.homeDirectory when lifelog.almaPlugin.enable is true.";
        }
      ];

      home.packages = [ pkg ];

      xdg.configFile = {
        "agent-memory/config.json".text = configJson;
      }
      // lib.optionalAttrs (almaPluginEnabled && almaPluginXdgRel != null) {
        "${almaPluginXdgRel}/manifest.json".text = almaPluginManifest;
        "${almaPluginXdgRel}/main.ts".source =
          "${pkg}/lib/agent-memory/extensions/alma-lifelog-context/main.ts";
        "${almaPluginXdgRel}/core.ts".source =
          "${pkg}/lib/agent-memory/extensions/alma-lifelog-context/core.ts";
      };

      home.file = lib.mkIf (almaPluginEnabled && almaPluginHomeRel != null) {
        "${almaPluginHomeRel}/manifest.json".text = almaPluginManifest;
        "${almaPluginHomeRel}/main.ts".source =
          "${pkg}/lib/agent-memory/extensions/alma-lifelog-context/main.ts";
        "${almaPluginHomeRel}/core.ts".source =
          "${pkg}/lib/agent-memory/extensions/alma-lifelog-context/core.ts";
      };

      warnings = lib.optional (pkgs.stdenv.hostPlatform.isDarwin && cfg.environmentFile != null) ''
        programs.agent-memory.environmentFile is only used by systemd user services on Linux.
        On macOS (launchd), use programs.agent-memory.apiKeyFile to load your API key from a runtime file.
      '';

      home.activation.agentMemoryTargets = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        if ! XDG_CONFIG_HOME="${config.xdg.configHome}" XDG_STATE_HOME="${config.xdg.stateHome}" run --quiet "${pkg}/bin/agent-memory" install-targets \
          --mcp-cmd "${pkg}/bin/agent-memory-mcp"; then
          echo "agent-memory: error: target setup failed during Home Manager activation" >&2
          exit 1
        fi
      '';

      systemd.user.services = lib.mkIf pkgs.stdenv.hostPlatform.isLinux (
        {
          agent-memory-archive = {
            Unit.Description = "Collect lossless L2 conversations and refresh Recent Conversations memory";
            Service = {
              Type = "oneshot";
              UMask = "0077";
              Environment = [
                "XDG_CONFIG_HOME=${config.xdg.configHome}"
                "XDG_STATE_HOME=${config.xdg.stateHome}"
              ];
              ExecStart = "${pkg}/bin/agent-memory archive";
            }
            // lib.optionalAttrs (cfg.environmentFile != null) {
              EnvironmentFile = cfg.environmentFile;
            };
          };

          agent-memory-dream = {
            Unit.Description = "Run offline Dreaming v3 synthesis and inject L0/L1 memory to agents";
            Service = {
              Type = "oneshot";
              UMask = "0077";
              Environment = [
                "XDG_CONFIG_HOME=${config.xdg.configHome}"
                "XDG_STATE_HOME=${config.xdg.stateHome}"
              ];
              ExecStart = "${pkg}/bin/agent-memory sync";
            }
            // lib.optionalAttrs (cfg.environmentFile != null) {
              EnvironmentFile = cfg.environmentFile;
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.xiaomi.enable) {
          agent-memory-lifelog-xiaomi = {
            Unit = {
              Description = "Sync Xiaomi Mi Fitness health data into lifelog.sqlite";
              After = [ "network-online.target" ];
            };
            Service = {
              Type = "oneshot";
              UMask = "0077";
              Environment = [
                "XDG_CONFIG_HOME=${config.xdg.configHome}"
                "XDG_STATE_HOME=${config.xdg.stateHome}"
              ];
              ExecStart = "${pkg}/bin/agent-memory lifelog sync xiaomi";
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.browser.enable) {
          agent-memory-lifelog-browser = {
            Unit.Description = "Incremental read-only browser history sync into lifelog.sqlite";
            Service = {
              Type = "oneshot";
              UMask = "0077";
              Environment = [
                "XDG_CONFIG_HOME=${config.xdg.configHome}"
                "XDG_STATE_HOME=${config.xdg.stateHome}"
              ];
              ExecStart = "${pkg}/bin/agent-memory lifelog sync browser";
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.desktop.enable) {
          agent-memory-lifelog-desktop = {
            Unit = {
              Description = "Track desktop foreground application and idle/lock sessions into lifelog.sqlite";
              PartOf = [ "graphical-session.target" ];
              After = [ "graphical-session.target" ];
            };
            Service = {
              Type = "simple";
              UMask = "0077";
              Restart = "on-failure";
              RestartSec = "5s";
              Environment = [
                "XDG_CONFIG_HOME=${config.xdg.configHome}"
                "XDG_STATE_HOME=${config.xdg.stateHome}"
              ];
              ExecStart = "${pkg}/bin/agent-memory lifelog desktop-watch";
            };
            Install.WantedBy = [ "graphical-session.target" ];
          };
        }
        //
          lib.optionalAttrs
            (cfg.lifelog.enable && cfg.lifelog.appleHealth.enable && cfg.lifelog.appleHealth.ingest.enable)
            {
              agent-memory-lifelog-apple-health = {
                Unit = {
                  Description = "Apple Health HTTP ingest server for lifelog.sqlite";
                  After = [ "network-online.target" ];
                };
                Service = {
                  Type = "simple";
                  UMask = "0077";
                  Restart = "on-failure";
                  RestartSec = "5s";
                  Environment = [
                    "XDG_CONFIG_HOME=${config.xdg.configHome}"
                    "XDG_STATE_HOME=${config.xdg.stateHome}"
                  ];
                  ExecStart = "${pkg}/bin/agent-memory lifelog apple-health-server";
                };
                Install.WantedBy = [ "default.target" ];
              };
            }
      );

      systemd.user.timers = lib.mkIf pkgs.stdenv.hostPlatform.isLinux (
        {
          agent-memory-archive = {
            Unit.Description = "Periodic lossless L2 conversation archiving";
            Timer = {
              OnCalendar = cfg.archiveInterval;
              Persistent = true;
            };
            Install.WantedBy = [ "timers.target" ];
          };

          agent-memory-dream = {
            Unit.Description = "Periodic offline Dreaming v3 memory synthesis";
            Timer = {
              OnCalendar = cfg.dreaming.interval;
              RandomizedDelaySec = "5m";
              Persistent = true;
            };
            Install.WantedBy = [ "timers.target" ];
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.xiaomi.enable) {
          agent-memory-lifelog-xiaomi = {
            Unit.Description = "Periodic Xiaomi Mi Fitness lifelog sync";
            Timer = {
              OnCalendar = cfg.lifelog.xiaomi.interval;
              RandomizedDelaySec = "5m";
              Persistent = true;
            };
            Install.WantedBy = [ "timers.target" ];
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.browser.enable) {
          agent-memory-lifelog-browser = {
            Unit.Description = "Periodic read-only browser history lifelog sync";
            Timer = {
              OnCalendar = cfg.lifelog.browser.interval;
              RandomizedDelaySec = "2m";
              Persistent = true;
            };
            Install.WantedBy = [ "timers.target" ];
          };
        }
      );

      launchd.agents = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin (
        {
          agent-memory-archive = {
            enable = true;
            config = {
              ProgramArguments = [
                "${pkg}/bin/agent-memory"
                "archive"
              ];
              EnvironmentVariables = {
                XDG_CONFIG_HOME = config.xdg.configHome;
                XDG_STATE_HOME = config.xdg.stateHome;
              };
              StartInterval = cfg.launchd.archiveStartInterval;
              ProcessType = "Background";
              Umask = 63;
            };
          };

          agent-memory-dream = {
            enable = true;
            config = {
              ProgramArguments = [
                "${pkg}/bin/agent-memory"
                "sync"
              ];
              EnvironmentVariables = {
                XDG_CONFIG_HOME = config.xdg.configHome;
                XDG_STATE_HOME = config.xdg.stateHome;
              };
              StartCalendarInterval = cfg.launchd.dreamStartCalendarInterval;
              ProcessType = "Background";
              Umask = 63;
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.xiaomi.enable) {
          agent-memory-lifelog-xiaomi = {
            enable = true;
            config = {
              ProgramArguments = [
                "${pkg}/bin/agent-memory"
                "lifelog"
                "sync"
                "xiaomi"
              ];
              EnvironmentVariables = {
                XDG_CONFIG_HOME = config.xdg.configHome;
                XDG_STATE_HOME = config.xdg.stateHome;
              };
              StartInterval = 14400;
              ProcessType = "Background";
              Umask = 63;
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.browser.enable) {
          agent-memory-lifelog-browser = {
            enable = true;
            config = {
              ProgramArguments = [
                "${pkg}/bin/agent-memory"
                "lifelog"
                "sync"
                "browser"
              ];
              EnvironmentVariables = {
                XDG_CONFIG_HOME = config.xdg.configHome;
                XDG_STATE_HOME = config.xdg.stateHome;
              };
              StartInterval = 7200;
              ProcessType = "Background";
              Umask = 63;
            };
          };
        }
        // lib.optionalAttrs (cfg.lifelog.enable && cfg.lifelog.desktop.enable) {
          agent-memory-lifelog-desktop = {
            enable = true;
            config = {
              ProgramArguments = [
                "${pkg}/bin/agent-memory"
                "lifelog"
                "desktop-watch"
              ];
              EnvironmentVariables = {
                XDG_CONFIG_HOME = config.xdg.configHome;
                XDG_STATE_HOME = config.xdg.stateHome;
              };
              KeepAlive = true;
              RunAtLoad = true;
              ProcessType = "Background";
              Umask = 63;
            };
          };
        }
      );
    })

    (lib.mkIf cfg.backup.enable {
      assertions = [
        {
          assertion = cfg.backup.repo != "";
          message = "programs.agent-memory.backup.repo must be set when programs.agent-memory.backup.enable is true.";
        }
        {
          assertion = !hasEmbeddedCredentials;
          message = "programs.agent-memory.backup.repo must not embed credentials in the URL because it is stored in the Nix store and service configuration; use SSH keys or a Git credential helper instead.";
        }
      ];

      home.packages = [ cfg.backup.package ];

      systemd.user.services.agent-memory-backup = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit = {
          Description = "Hot backup of agent-memory SQLite archive and Markdown state";
          After = [ "network-online.target" ];
          StartLimitIntervalSec = "2h";
          StartLimitBurst = 3;
        };
        Service = {
          Type = "oneshot";
          UMask = "0077";
          NoNewPrivileges = true;
          ExecStart = "${cfg.backup.package}/bin/agent-memory-backup";
          Restart = "on-failure";
          RestartSec = "10min";
          Environment = [
            "XDG_CACHE_HOME=${config.xdg.cacheHome}"
            "XDG_STATE_HOME=${config.xdg.stateHome}"
            "AGENT_MEMORY_DATA_DIR=${cfg.dataDir}"
            "AGENT_MEMORY_BACKUP_REPO=${cfg.backup.repo}"
            "AGENT_MEMORY_BACKUP_SUBDIR=${cfg.backup.subdir}"
            "AGENT_MEMORY_BACKUP_BRANCH=${cfg.backup.branch}"
            "AGENT_MEMORY_BACKUP_LIFELOG=${if cfg.lifelog.backup then "1" else "0"}"
          ]
          ++ lib.optional (cfg.backup.cacheDir != null) "AGENT_MEMORY_BACKUP_CACHE=${cfg.backup.cacheDir}";
        };
      };

      systemd.user.timers.agent-memory-backup = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        Unit.Description = "Periodic hot backup of agent-memory data";
        Timer = {
          OnCalendar = cfg.backup.calendar;
          Persistent = true;
          RandomizedDelaySec = cfg.backup.randomizedDelaySec;
          AccuracySec = "1m";
        };
        Install.WantedBy = [ "timers.target" ];
      };

      launchd.agents.agent-memory-backup = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
        enable = true;
        config = {
          ProgramArguments = [
            "${cfg.backup.package}/bin/agent-memory-backup"
          ];
          EnvironmentVariables = {
            XDG_CACHE_HOME = config.xdg.cacheHome;
            XDG_STATE_HOME = config.xdg.stateHome;
            AGENT_MEMORY_DATA_DIR = cfg.dataDir;
            AGENT_MEMORY_BACKUP_REPO = cfg.backup.repo;
            AGENT_MEMORY_BACKUP_SUBDIR = cfg.backup.subdir;
            AGENT_MEMORY_BACKUP_BRANCH = cfg.backup.branch;
            AGENT_MEMORY_BACKUP_LIFELOG = if cfg.lifelog.backup then "1" else "0";
          }
          // lib.optionalAttrs (cfg.backup.cacheDir != null) {
            AGENT_MEMORY_BACKUP_CACHE = cfg.backup.cacheDir;
          };
          StartCalendarInterval = cfg.backup.launchdStartCalendarInterval;
          ProcessType = "Background";
          Umask = 63;
        }
        // lib.optionalAttrs (cfg.backup.launchd.standardOutPath != null) {
          StandardOutPath = cfg.backup.launchd.standardOutPath;
        }
        // lib.optionalAttrs (cfg.backup.launchd.standardErrorPath != null) {
          StandardErrorPath = cfg.backup.launchd.standardErrorPath;
        };
      };
    })
  ];
}
