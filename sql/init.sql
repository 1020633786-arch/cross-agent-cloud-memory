-- ============================================================================
-- 跨Agent云端记忆系统 (Cross-Agent Cloud Memory) · PostgreSQL / Supabase Schema
-- 用法：
--   - Supabase：复制到 Dashboard -> SQL Editor -> 点击 Run
--   - 自建 PostgreSQL：执行前可按需移除底部 RLS / service_role 授权语句
-- ============================================================================

-- 1. L2 锚点表（稳定事实：偏好 / 本机环境 / 坑 / 架构决策 / 未完成事项）
create table if not exists public.anchors (
  id text primary key,                        -- 稳定哈希ID，如 pitfall-a1b2c3d4e5
  category text not null,                     -- user | env | pitfall | decision | open
  title text not null,                        -- 简短标题（≤60字）
  content text not null,                      -- 结构化正文
  triggers text default '',                   -- 触发词（逗号或空格分隔）
  scope text default 'global',                -- global | machine:<主机名> | platform:<平台> | <主题>
  status text default 'active',               -- active | dead | done | superseded
  dead_reason text default '',                -- 失效或被替代原因
  source_device text default '',              -- 最后写入设备/账户
  source_ref text default '',                 -- 证据引用
  version integer default 1,                  -- 递增版本号
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index if not exists idx_anchors_category on public.anchors(category);
create index if not exists idx_anchors_status on public.anchors(status);
create index if not exists idx_anchors_updated on public.anchors(updated_at desc);

-- 2. L0 跨平台会话线索表（append-only，按设备+账户+会话水位线增量采集）
create table if not exists public.events (
  id text primary key,                        -- 唯一ID：ev-<platform>-<account>-<session>-<seq>
  device_id text not null,                    -- 设备名
  account text not null,                      -- 系统账户名
  platform text not null,                     -- claude | antigravity | workbuddy | dsh | custom
  session_id text not null,                   -- 会话短ID
  title text default '',                      -- 会话标题或首句主题
  ts timestamptz not null,                    -- 事件时间（UTC ISO）
  role text default 'turn',                   -- user | assistant | turn | summary
  summary text not null,                      -- 脱敏并截断后的高价值线索（≤400字）
  files_touched text default '',              -- 涉及的关键文件名
  source_ref text not null,                   -- 本地原文定位指针（file#Lxx 或 step N）
  created_at timestamptz default now()
);

create index if not exists idx_events_ts on public.events(ts desc);
create index if not exists idx_events_platform_acc on public.events(platform, account);
create index if not exists idx_events_session on public.events(session_id);

-- 3. 设备同步心跳表（同时可防止部分免费云数据库长期无访问休眠）
create table if not exists public.sync_state (
  device_account text primary key,            -- 如 DEV-PC:ALL
  last_push_at timestamptz default now(),
  last_pull_at timestamptz default now(),
  event_count integer default 0,
  anchor_count integer default 0,
  meta jsonb default '{}'::jsonb
);

-- 4. Supabase 安全锁：强制启用 RLS 且不建任何 anon 公开策略
--    效果：任何拿到项目 URL 或 anon key 的外部请求均 0 权限
--    仅本机 config.local.json 里的 service_role 私钥拥有完整读写权限
alter table public.anchors enable row level security;
alter table public.events enable row level security;
alter table public.sync_state enable row level security;

grant usage on schema public to service_role;
grant all privileges on table public.anchors to service_role;
grant all privileges on table public.events to service_role;
grant all privileges on table public.sync_state to service_role;
