import type { ApprovalRequest, SessionSummary } from '@rein/protocol';
import type { NotificationConfig } from '../config/configStore.js';

export interface PushMessage {
  title: string;
  body: string;
  priority: 'high' | 'default';
  deepLink: string;
  group?: string;
}

export interface NotificationProvider {
  readonly name: string;
  send(msg: PushMessage): Promise<void>;
}

export class BarkNotificationProvider implements NotificationProvider {
  readonly name = 'bark';

  constructor(
    private readonly endpoint: string,
    private readonly sound?: string,
    private readonly group = 'Rein',
  ) {}

  async send(msg: PushMessage): Promise<void> {
    const base = this.endpoint.replace(/\/+$/, '');
    const payload = {
      title: msg.title,
      body: msg.body,
      group: msg.group ?? this.group,
      url: msg.deepLink,
      level: msg.priority === 'high' ? 'timeSensitive' : 'active',
      ...(this.sound ? { sound: this.sound } : {}),
    };
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Bark push failed with HTTP ${res.status}`);
    }
  }
}

export class NtfyNotificationProvider implements NotificationProvider {
  readonly name = 'ntfy';

  constructor(
    private readonly topicUrl: string,
    private readonly token?: string,
  ) {}

  async send(msg: PushMessage): Promise<void> {
    const headers: Record<string, string> = {
      Title: msg.title,
      Priority: msg.priority === 'high' ? 'high' : 'default',
      Click: msg.deepLink,
      Tags: msg.priority === 'high' ? 'warning,robot' : 'white_check_mark,robot',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const res = await fetch(this.topicUrl, {
      method: 'POST',
      headers,
      body: msg.body,
    });
    if (!res.ok) {
      throw new Error(`ntfy push failed with HTTP ${res.status}`);
    }
  }
}

/**
 * Placeholder provider interface for direct Mac -> Apple APNs HTTP/2 push.
 * Ready to be enabled once a paid Apple Developer account & .p8 Auth Key are configured.
 */
export class ApnsNotificationProvider implements NotificationProvider {
  readonly name = 'apns';

  constructor(private readonly bundleId: string) {}

  async send(msg: PushMessage): Promise<void> {
    // Direct HTTP/2 JWT push to api.push.apple.com requires paid Apple Developer .p8 key.
    console.warn(
      `[rein:apns] Direct APNs provider configured for ${this.bundleId}, skipped until .p8 signing is enabled: ${msg.title}`,
    );
  }
}

export class NotificationDispatcher {
  private providers: NotificationProvider[] = [];

  constructor(config: NotificationConfig) {
    this.configure(config);
  }

  configure(config: NotificationConfig): void {
    const list: NotificationProvider[] = [];
    if (config.bark?.enabled && config.bark.endpoint) {
      list.push(
        new BarkNotificationProvider(
          config.bark.endpoint,
          config.bark.sound,
          config.bark.group ?? 'Rein',
        ),
      );
    }
    if (config.ntfy?.enabled && config.ntfy.topicUrl) {
      list.push(new NtfyNotificationProvider(config.ntfy.topicUrl, config.ntfy.token));
    }
    if (config.apns?.enabled && config.apns.bundleId) {
      list.push(new ApnsNotificationProvider(config.apns.bundleId));
    }
    this.providers = list;
  }

  async notifyApprovalRequested(approval: ApprovalRequest): Promise<void> {
    await this.dispatch({
      title: `需要审批 · ${approval.agentName}`,
      body: `${approval.workspaceName}: ${approval.title}${approval.command ? `\n$ ${approval.command}` : ''}`,
      priority: 'high',
      deepLink: `rein://session/${approval.sessionId}`,
      group: 'Rein Approvals',
    });
  }

  async notifyTurnCompleted(session: SessionSummary): Promise<void> {
    await this.dispatch({
      title: `任务完成 · ${session.agentName}`,
      body: `${session.workspaceName}: ${session.lastMessagePreview ?? session.title}`,
      priority: 'default',
      deepLink: `rein://session/${session.id}`,
      group: 'Rein Sessions',
    });
  }

  async notifyTurnFailed(session: SessionSummary, error: string): Promise<void> {
    await this.dispatch({
      title: `任务出错 · ${session.agentName}`,
      body: `${session.workspaceName}: ${error}`,
      priority: 'high',
      deepLink: `rein://session/${session.id}`,
      group: 'Rein Sessions',
    });
  }

  private async dispatch(msg: PushMessage): Promise<void> {
    if (this.providers.length === 0) return;
    await Promise.allSettled(
      this.providers.map(async (provider) => {
        try {
          await provider.send(msg);
        } catch (err) {
          console.error(`[rein:notify:${provider.name}] failed:`, err);
        }
      }),
    );
  }
}
