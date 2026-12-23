BEGIN;

-- 外の AI（Codex・Claude Code）が使う CLI の接続（#361。docs/architecture/editor-cli.md §2・§3・§5）。
-- 平文は持たない: 許可の行は verifier のハッシュ（challenge）、接続の行は鍵のハッシュ（SHA-256 の 16 進）だけ。
-- 新しい表を足すだけで、既存の行には触れない。読み書きは packages/editor-store/src/cli-connections.ts。

-- 本人が画面で「許可」を押してから 5 分だけ残る行。CLI が verifier を示すと、消して接続を 1 つ作る。
-- 期限切れは次の許可のときに消す。
CREATE TABLE cli_login_grants (
  -- base64url(sha256(verifier))
  challenge text PRIMARY KEY CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  owner text NOT NULL CHECK (length(owner) BETWEEN 1 AND 256),
  -- 許可したときのログインの方式（EDITOR_AUTH_MODE）。接続に引き継ぐ
  auth_mode text NOT NULL CHECK (auth_mode IN ('niho', 'google', 'stub')),
  expires_at timestamptz NOT NULL
);

-- 期限切れの掃除
CREATE INDEX cli_login_grants_expires_idx ON cli_login_grants (expires_at);

-- 端末ごとの接続。鍵は受け取りの応答に 1 回だけ平文で入り、ここにはハッシュだけが残る。
CREATE TABLE cli_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner text NOT NULL CHECK (length(owner) BETWEEN 1 AND 256),
  -- 方式が違えば通さない（stub で作った鍵が本番で通らないように）
  auth_mode text NOT NULL CHECK (auth_mode IN ('niho', 'google', 'stub')),
  -- 本人が見分けるための名前（端末の名前）
  label text NOT NULL CHECK (btrim(label) <> '' AND length(label) <= 80),
  sha256 text NOT NULL UNIQUE CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  -- この接続が最後に本文を書いたページと、そのときの revision（続けて書くあいだ版を 1 つにまとめる。§5）。
  -- ページが完全に消えても接続は残るので、外部キーは張らない（無いページと一致しても何も起きない）
  last_write_page_id uuid,
  last_write_revision integer CHECK (last_write_revision > 0),
  last_write_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (num_nonnulls(last_write_page_id, last_write_revision, last_write_at) IN (0, 3))
);

-- 本人の有効な接続の一覧と、数の上限
CREATE INDEX cli_connections_owner_idx ON cli_connections (owner, created_at) WHERE revoked_at IS NULL;

COMMIT;
