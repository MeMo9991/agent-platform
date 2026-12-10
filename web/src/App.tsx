import { lazy, Suspense, useEffect, useState } from 'react';
import { RiAddLine, RiDashboardLine, RiFileList2Line, RiSettings3Line, RiSideBarLine } from '@remixicon/react';
import { Button } from '@/components/ui';
import { api } from './app/api';
import { OverviewPage } from './pages/overview';
import { cx } from '@/utils/cx';
import beeIcon from './assets/bee-icon.png';

const ManualSubmit = lazy(() => import('./features/manual-submit').then(module => ({ default: module.ManualSubmit })));
const EventPage = lazy(() => import('./pages/event').then(module => ({ default: module.EventPage })));
const TaskDetailPage = lazy(() => import('./pages/task-detail').then(module => ({ default: module.TaskDetailPage })));
const TasksPage = lazy(() => import('./pages/tasks').then(module => ({ default: module.TasksPage })));
const SettingsPage = lazy(() => import('./pages/settings').then(module => ({ default: module.SettingsPage })));

type Config = { actorId: string; repoKeys: string[]; unverifiedRepoKeys?: string[]; writableRepoKeys?: string[]; manualCloneRoot?: string; projectGroups: {
  projectKey: string; repoKeys: string[]; defaultRepoKey?: string }[] };
export default function App() {
  const [hash, setHash] = useState(location.hash || '#/');
  const [config, setConfig] = useState<Config>();
  const [error, setError] = useState('');
  const [sidebarHidden, setSidebarHidden] = useState(false);
  useEffect(() => { const update = () => setHash(location.hash || '#/');
    addEventListener('hashchange', update); return () => removeEventListener('hashchange', update); }, []);
  useEffect(() => {
    void api<Config>('/api/config').then(value => { setConfig(value); setError(''); })
      .catch(cause => { setConfig(undefined); setError(String(cause)); });
  }, []);
  if (!config) return <main className="dashboard-loading"><div className="dashboard-loading-card" role="status">
    {error ? <p role="alert" className="error">看板加载失败：{error}</p> : <p>正在加载看板…</p>}
  </div></main>;
  const segments = hash.replace(/^#\//, '').split('/');
  const section = segments[0] === 'tasks' ? 'tasks' : segments[0] === 'new' ? 'new' : segments[0] === 'settings' ? 'settings' : 'overview';
  const page = segments[0] === 'tasks' && segments[1] ? <TaskDetailPage key={segments[1]} id={decodeURIComponent(segments[1])}
    actorId={config.actorId} writableRepoKeys={config.writableRepoKeys ?? []}
    manualCloneRoot={config.manualCloneRoot} initialTab={segments[2] === 'actions' ? 'actions' : 'overview'} />
    : segments[0] === 'tasks' ? <TasksPage repoKeys={config.repoKeys} />
    : segments[0] === 'events' && segments[1] ? <EventPage id={decodeURIComponent(segments[1])} repoKeys={config.repoKeys}
      unverifiedRepoKeys={config.unverifiedRepoKeys ?? []} />
    : segments[0] === 'new' ? <ManualSubmit key={hash} projectGroups={config.projectGroups}
      reopenTaskId={segments[1] === 'reopen' && segments[2] ? decodeURIComponent(segments[2]) : undefined} />
    : segments[0] === 'settings' ? <SettingsPage /> : <OverviewPage projectGroups={config.projectGroups} />;
  const navigation = [
    { id: 'overview', href: '#/', label: '待办总览', icon: RiDashboardLine },
    { id: 'tasks', href: '#/tasks', label: '任务列表', icon: RiFileList2Line },
    { id: 'new', href: '#/new', label: '提交任务', icon: RiAddLine },
    { id: 'settings', href: '#/settings', label: '配置', icon: RiSettings3Line },
  ];
  return <div className={cx('workspace', sidebarHidden && 'sidebar-hidden')}><aside id="workspace-sidebar" className="sidebar" hidden={sidebarHidden}>
    <a className="brand" href="#/"><span className="brand-mark brand-mark-bee"><img src={beeIcon} alt="" width={36} height={36} /></span><span>Agent Platform<small>任务控制台</small></span></a>
    <div className="sidebar-menu"><div className="nav-label">工作区</div><nav aria-label="主导航">{navigation.map(item => <a key={item.id} href={item.href}
      aria-current={section === item.id ? 'page' : undefined}
      className={cx('nav-link', section === item.id && 'active')}><item.icon aria-hidden />{item.label}</a>)}</nav></div>
    <div className="sidebar-footer"><span className="avatar">{config.actorId.slice(0, 1).toUpperCase()}</span><span><strong>{config.actorId}</strong><small>操作记录标签</small></span></div>
  </aside><div className="workspace-main"><main className="content">
    <div className="workspace-toolbar"><Button variant="ghost" size="xs" iconOnly leadingIcon={RiSideBarLine}
      aria-label={sidebarHidden ? '展开侧栏' : '隐藏侧栏'} title={sidebarHidden ? '展开侧栏' : '隐藏侧栏'}
      aria-controls="workspace-sidebar" aria-expanded={!sidebarHidden} onClick={() => setSidebarHidden(value => !value)} />
    <nav className="workspace-breadcrumb" aria-label="面包屑"><a href="#/">工作台</a><span aria-hidden>›</span>
      <span>{navigation.find(item => item.id === section)?.label ?? '待办总览'}</span>
      {segments[1] && ['tasks', 'events'].includes(segments[0]) && <><span aria-hidden>›</span><span>{segments[0] === 'tasks' ? '任务详情' : '事件详情'}</span></>}
    </nav></div><Suspense fallback={<p role="status">正在加载页面…</p>}>{page}</Suspense></main></div></div>;
}
