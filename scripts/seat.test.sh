#!/usr/bin/env bash
# seat.sh を使い捨ての一時リポジトリで確かめる。GitHub にも実際の座席にも触れない。
# 「隣に niho-editor がある / 無い（bare だけ）」×「remote.origin.fetch がある / 無い」の 4 構成で同じ確認をする。
# docs-core-ci.yml の docs-mac-frontend job が走らせる（必須チェックで、変更の場所によらず走る）。
#
#   scripts/seat.test.sh
set -euo pipefail

seat_sh="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/seat.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 呼び出し元の git の環境と利用者の設定を持ち込まない。
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=seat-test GIT_AUTHOR_EMAIL=seat-test@example.invalid
export GIT_COMMITTER_NAME=seat-test GIT_COMMITTER_EMAIL=seat-test@example.invalid

case_name=""
fail() { printf 'seat.test [%s]: %s\n' "$case_name" "$*" >&2; exit 1; }
same() { [[ "$1" == "$2" ]] || fail "$3（期待: $2 / 実際: $1）"; }

# seat <座席> <引数...>: 座席の中で seat.sh を走らせ、出力を $out に入れる。
seat() {
  local dir="$1"; shift
  out="$(cd "$dir" && "$seat_sh" "$@" 2>&1)"
}
accept() { seat "$@" || fail "seat.sh ${*:2} が失敗した: $out"; }
refuse() {
  local expected="$1"; shift
  if seat "$@"; then fail "seat.sh ${*:2} が止まらなかった: $out"; fi
  [[ "$out" == *"$expected"* ]] || fail "seat.sh ${*:2} が別の理由で止まった: $out"
}
expect_status() {
  accept "$1" status
  printf '%s\n' "$out" | grep -Eq "^$2 +$3" || fail "status に「$2 $3」が無い: $out"
}

commit() { git -C "$1" commit --quiet --allow-empty -m "$2"; }
head_of() { git -C "$1" rev-parse HEAD; }
remote_main() { git -C "$1" ls-remote origin refs/heads/main | cut -f1; }

# 別の人が GitHub へ push したことにする（座席の refs/remotes/origin/* は古いまま残る）。
push_from_elsewhere() {
  commit "$root/elsewhere" "$1"
  git -C "$root/elsewhere" push --quiet origin "HEAD:refs/heads/$1"
}

run_case() {
  local base_kind="$1" refspec="$2" base one two before config
  case_name="$base_kind, refspec $refspec"
  root="$work/$base_kind-$refspec"
  mkdir -p "$root/seats"

  git init --quiet --bare -b main "$root/remote.git"
  git clone --quiet "$root/remote.git" "$root/elsewhere" 2>/dev/null
  git -C "$root/elsewhere" switch --quiet -C main
  push_from_elsewhere main

  if [[ "$base_kind" == bare ]]; then
    base="$root/seats/niho-editor-repo.git"
    git clone --quiet --bare "$root/remote.git" "$base"
  else
    base="$root/seats/niho-editor"
    git clone --quiet "$root/remote.git" "$base"
  fi
  git -C "$base" fetch --quiet origin '+refs/heads/*:refs/remotes/origin/*'
  git -C "$base" config --unset-all remote.origin.fetch || true
  if [[ "$refspec" == present ]]; then
    git -C "$base" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  fi
  one="$root/seats/niho-editor-1"
  two="$root/seats/niho-editor-2"
  git -C "$base" worktree add --quiet -b topic/one "$one" origin/main
  git -C "$base" worktree add --quiet --detach "$two" origin/main
  config="$(git -C "$base" config --local --list)"

  # status は座席を全部並べる。
  expect_status "$one" niho-editor-1 '再利用可・branch保持 +topic/one'
  expect_status "$one" niho-editor-2 '空き'

  # start は、手元の origin/main が古くても GitHub の最新の main から作り、前の branch を残す。
  commit "$one" "unpushed work"
  before="$(head_of "$one")"
  push_from_elsewhere main
  accept "$one" start topic/two
  same "$(head_of "$one")" "$(remote_main "$one")" "start が最新の main から作っていない"
  same "$(git -C "$one" branch --show-current)" topic/two "start が branch を切り替えていない"
  same "$(git -C "$one" rev-parse topic/one)" "$before" "start が前の branch を動かした"

  # 同じ名前の branch は、手元だけにあっても GitHub だけにあっても上書きしない。
  refuse "branch が既にあります" "$one" start topic/one
  push_from_elsewhere topic/remote-only
  refuse "branch が既にあります" "$one" start topic/remote-only
  same "$(git -C "$one" branch --show-current)" topic/two "断ったのに branch が変わった"

  # 未コミットの差分がある座席は切り替えない。
  echo draft > "$one/draft.txt"
  expect_status "$one" niho-editor-1 '変更あり・保護'
  refuse "作業差分があります" "$one" start topic/three
  refuse "作業差分があります" "$one" release
  same "$(cat "$one/draft.txt")" draft "未コミットの差分が変わった"
  same "$(git -C "$one" branch --show-current)" topic/two "差分があるのに branch が変わった"
  rm "$one/draft.txt"

  # branch の無い、remote に無い commit がある座席は切り替えない。
  commit "$two" "detached work"
  before="$(head_of "$two")"
  expect_status "$two" niho-editor-2 '要確認・branchなしcommit 1 件'
  refuse "remote 未到達の commit があります" "$two" start topic/three
  refuse "remote 未到達の commit があります" "$two" release
  same "$(head_of "$two")" "$before" "保護する commit から HEAD が動いた"

  # その commit が GitHub に届いたあとは、release が最新の main へ戻す。
  git -C "$two" push --quiet origin HEAD:refs/heads/topic/saved
  push_from_elsewhere main
  accept "$two" release
  same "$(head_of "$two")" "$(remote_main "$two")" "release が最新の main に戻していない"
  expect_status "$two" niho-editor-2 '空き'

  # 座席の外では start しない。共有の git 設定は変えない。
  if [[ "$base_kind" == clone ]]; then
    expect_status "$base" niho-editor-1 '再利用可・branch保持 +topic/two'
    refuse "niho-editor-N seat 内で実行してください" "$base" start topic/three
  fi
  same "$(git -C "$base" config --local --list)" "$config" "共有の git 設定が変わった"
  printf 'ok: %s\n' "$case_name"
}

# 4 構成は別々のリポジトリなので、同時に走らせる。
pids=()
for base_kind in bare clone; do
  for refspec in absent present; do
    run_case "$base_kind" "$refspec" &
    pids+=("$!")
  done
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
exit "$failed"
