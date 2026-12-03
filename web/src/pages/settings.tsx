import { useEffect, useState } from 'react';
import { api } from '../app/api';
import { Button } from '@/components/base/buttons/button';
import { Card } from '../components/ui';

type Settings = {
  revision: string;
  projectGroups: { projectKey: string; tokenConfigured: boolean }[];
  agents: { kind: string; patConfigured: boolean }[];
  devopsCredentials: { source: string; configured: boolean; error?: string };
};
type CredentialGroup = 'projectGroupToken' | 'agentPat' | 'devopsCredentials';

export function SettingsPage() {
  const [settings, setSettings] = useState<Settings>();
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [authorization, setAuthorization] = useState('');
  const [cookie, setCookie] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    void api<Settings>('/api/settings').then(setSettings).catch(cause => setError(String(cause)));
  }, []);

  async function save(group: CredentialGroup, value: unknown, saved: () => void, id = group as string) {
    if (!settings || busy) return;
    setBusy(id); setError(''); setNotice('');
    try {
      await api(`/api/settings/${group}`, { method: 'PUT', body: { expectedRevision: settings.revision, value } });
      saved();
      setNotice(group === 'projectGroupToken'
        ? '仓库 Token 已保存，下次请求生效；自动创建 PR/MR 的写入权限需重启预检后更新。'
        : '凭据已保存，下次使用时生效。');
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(undefined); }
  }

  const sections = settings ? [
    { title: '仓库 Token', group: 'projectGroupToken' as const,
      items: settings.projectGroups.map(group => ({ key: group.projectKey, configured: group.tokenConfigured })) },
    { title: 'Agent PAT', group: 'agentPat' as const,
      items: settings.agents.map(agent => ({ key: agent.kind, configured: agent.patConfigured })) },
  ] : [];
  return <div className="stack settings-page">
    <header className="page-heading"><h1>配置</h1></header>
    <Card className="settings-credentials">
      {!settings && !error && <p role="status">正在加载凭据…</p>}
      {sections.map(section => <section className="settings-credential-section" key={section.group}>
        <h2>{section.title}</h2>
        {section.items.length === 0 && <p className="muted">配置文件中暂无{section.title === '仓库 Token' ? '项目组' : 'Agent'}。</p>}
        {section.items.map(item => {
          const id = `${section.group}:${item.key}`;
          const token = tokens[id] ?? '';
          return <form className="settings-token-row" key={id} aria-labelledby={`${id}:label`}
            method="post" onSubmit={event => {
              event.preventDefault();
              void save(section.group, section.group === 'projectGroupToken'
                ? { projectKey: item.key, token: token.trim() } : { agentKind: item.key, token: token.trim() }, () => {
                setTokens(current => ({ ...current, [id]: '' }));
                setSettings(current => current && (section.group === 'projectGroupToken'
                  ? { ...current, projectGroups: current.projectGroups.map(group => group.projectKey === item.key
                    ? { ...group, tokenConfigured: true } : group) }
                  : { ...current, agents: current.agents.map(agent => agent.kind === item.key
                    ? { ...agent, patConfigured: true } : agent) }));
              }, id);
            }}>
            <label id={`${id}:label`} htmlFor={id}>{item.key}
              <input id={id} name="token" type="password" autoComplete="new-password" required
                maxLength={4096} value={token}
                placeholder={item.configured ? '已配置，输入新值可替换' : `输入 ${section.title}`}
                onChange={event => setTokens(current => ({ ...current, [id]: event.target.value }))} />
            </label>
            <Button type="submit" size="small" variant="ghost"
              className="text-text-secondary hover:bg-background-secondary-hover hover:text-text-primary" disabled={Boolean(busy)}>
              {busy === id ? '保存中…' : '保存'}</Button>
          </form>;
        })}
      </section>)}
      {settings && <section className="settings-credential-section">
        <h2 id="devops-credentials-heading">DevOps 凭据</h2>
        {settings.devopsCredentials.source === 'external' ? <p className="muted">当前由外部鉴权模块提供凭据。</p> : <>
          {settings.devopsCredentials.error && <p role="alert" className="error">本机凭据无法读取，请重新录入两项。</p>}
          <form className="settings-token-row" aria-labelledby="devops-credentials-heading" method="post"
            onSubmit={event => {
              event.preventDefault();
              void save('devopsCredentials', { authorization: authorization.trim() || undefined,
                cookie: cookie.trim() || undefined }, () => {
                setAuthorization(''); setCookie('');
                setSettings(current => current && { ...current,
                  devopsCredentials: { ...current.devopsCredentials, configured: true, error: undefined } });
              });
            }}>
            <label htmlFor="devops-authorization">Authorization
              <input id="devops-authorization" name="authorization" type="password" autoComplete="new-password"
                required={!settings.devopsCredentials.configured || !cookie.trim()} value={authorization}
                placeholder={settings.devopsCredentials.configured ? '已配置，输入新值可替换' : '输入 Authorization'}
                onChange={event => setAuthorization(event.target.value)} />
            </label>
            <label htmlFor="devops-cookie">Cookie
              <input id="devops-cookie" name="cookie" type="password" autoComplete="new-password"
                required={!settings.devopsCredentials.configured} value={cookie}
                placeholder={settings.devopsCredentials.configured ? '已配置，输入新值可替换' : '输入 Cookie'}
                onChange={event => setCookie(event.target.value)} />
            </label>
            <Button type="submit" size="small" variant="ghost"
              className="text-text-secondary hover:bg-background-secondary-hover hover:text-text-primary" disabled={Boolean(busy)}>
              {busy === 'devopsCredentials' ? '保存中…' : '保存'}</Button>
          </form>
        </>}
      </section>}
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="settings-notice">{notice}</p>}
    </Card>
  </div>;
}
