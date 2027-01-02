import {
    buildLiveSummary,
    formatLifelogTag,
    shouldThrottleInjection,
    type ThrottleState,
} from './core.ts';

export {
    areSleepSessionsOverlapping,
    buildLiveSummary,
    cleanBrowserTitle,
    dedupeSleepMinutes,
    expandHome,
    extractTopDomains,
    formatDurationMin,
    formatLifelogTag,
    formatLocalDate,
    formatLocalHHMM,
    hasSleepStages,
    isUsefulDomain,
    LIFELOG_LIVE_HINT,
    normalizeAppName,
    normalizeDomain,
    openReadOnlyDb,
    shouldThrottleInjection,
} from './core.ts';

export async function activate(context: any) {
    const { logger, events, settings, commands, ui } = context;

    const getConfig = () => ({
        enabled: Boolean(settings.get('lifelogContext.enabled', true)),
        includeBrowserDomains: Boolean(settings.get('lifelogContext.includeBrowserDomains', true)),
        throttleMinutes: Number(settings.get('lifelogContext.throttleMinutes', 10)),
        dbPath: String(settings.get('lifelogContext.dbPath', '~/.local/state/agent-memory/lifelog.sqlite')),
    });

    const lastSentByThread = new Map<string, ThrottleState>();

    // Status bar toggle in chat composer
    const statusItem = ui.createStatusBarItem({
        id: 'lifelog-status',
        alignment: 'right',
        priority: 20,
    });
    statusItem.command = `${context.id}.toggle`;

    const refreshStatusBar = () => {
        const cfg = getConfig();
        statusItem.text = cfg.enabled ? 'Lifelog: ON' : 'Lifelog: OFF';
        statusItem.tooltip = cfg.enabled
            ? '实时个人日志上下文已开启（点击切换）'
            : '实时个人日志上下文已关闭（点击切换）';
    };
    refreshStatusBar();
    statusItem.show();

    const hookSub = events.on(
        'chat.message.willSend',
        async (input: any, output: any) => {
            const cfg = getConfig();
            if (!cfg.enabled) return;
            if (!input?.content || typeof input.content !== 'string') return;
            if (input.content.includes('<lifelog-live')) return;

            try {
                const summary = await buildLiveSummary(cfg.dbPath, {
                    includeBrowserDomains: cfg.includeBrowserDomains,
                });
                if (!summary) return;

                const threadKey = String(input.threadId || 'default');
                const prev = lastSentByThread.get(threadKey);
                const now = Date.now();

                if (shouldThrottleInjection(prev, summary, now, cfg.throttleMinutes)) {
                    return;
                }

                lastSentByThread.set(threadKey, { summary, at: now });
                output.content = `${input.content}\n\n${formatLifelogTag(summary)}`;
            } catch (err: any) {
                logger.warn(`lifelog-context query failed: ${err?.message || String(err)}`);
            }
        },
        { priority: 40 }
    );

    const toggleCmd = commands.register('toggle', {
        title: 'Toggle Lifelog Live Context',
        handler: async () => {
            const next = !getConfig().enabled;
            await settings.update('lifelogContext.enabled', next);
            refreshStatusBar();
            ui.showNotification(`Lifelog 实时上下文已${next ? '开启' : '关闭'}`, { type: 'info' });
            return { enabled: next };
        },
    });

    const previewCmd = commands.register('preview', {
        title: 'Preview Current Lifelog Summary',
        handler: async () => {
            const cfg = getConfig();
            const summary = await buildLiveSummary(cfg.dbPath, {
                includeBrowserDomains: cfg.includeBrowserDomains,
            });
            ui.showNotification(summary || '暂无近期 Lifelog 数据', { type: 'info', duration: 6000 });
            return { enabled: cfg.enabled, summary };
        },
    });

    const settingsSub = settings.onDidChange?.(() => refreshStatusBar());

    logger.info('lifelog-context plugin activated');

    return {
        dispose() {
            hookSub?.dispose?.();
            toggleCmd?.dispose?.();
            previewCmd?.dispose?.();
            settingsSub?.dispose?.();
            statusItem?.dispose?.();
            lastSentByThread.clear();
        },
    };
}
