#!/usr/bin/env python
"""2026-10-26 local patch 配套：把已卡住的会话列表时间按「定时任务投递也算活跃」纠正。

背景：apply-session-activity.mjs 只改宿主折叠逻辑，不改已落盘的投影缓存行
（刻意不 bump stateVersion，避免重算 2600+ 会话）。因此补丁生效前已经卡住的会话，
要么等它下一次定时投递自愈，要么用本脚本直接纠正缓存行。

做法：读该会话最后一次 schedule 投递事件的 time（且 seq <= 缓存行 seq，保证在已折叠前缀内），
若大于当前 lastPromptAt 且大于最后一次人类提问时间，则改写缓存行的
rows.sessionListMetadata.val.lastPromptAt，其余字段（ver/seq/其他键）一律不动。
改写前把原文件备份到 ~/.dsh/backup/session-projcache-activity-heal-<ts>/。

用法：
  python heal-session-activity.py            # 只处理今天有投递的会话
  python heal-session-activity.py --all      # 扫描所有会话（慢，2663 个日志）
  python heal-session-activity.py --dry-run
"""
import json, os, sys, glob, datetime, shutil
import zstandard

ROOT = os.path.expanduser('~/.dsh')
ALL = '--all' in sys.argv
DRY = '--dry-run' in sys.argv
TS = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
BK = os.path.join(ROOT, 'backup', f'session-projcache-activity-heal-{TS}')


def targets():
    sd = json.load(open(os.path.join(ROOT, 'storages/schedule.json'), encoding='utf-8'))['tables']['tasks']
    today = datetime.date.today().isoformat()
    out = {}
    for v in sd.values():
        for r in (v.get('deliveryHistory') or {}).get('records') or []:
            if ALL or r['deliveredAt'].startswith(today):
                out[v['sessionId']] = max(out.get(v['sessionId'], ''), r['deliveredAt'])
    return out


def fold(sid, seq):
    logs = sorted(glob.glob(os.path.join(ROOT, 'sessions', '*', sid, 'session*.jsonl.zstd')), key=os.path.getmtime)
    if not logs:
        return 0, 0
    with open(logs[-1], 'rb') as fh:
        raw = zstandard.ZstdDecompressor().stream_reader(fh, read_across_frames=True).read()
    human = sched = 0
    for line in raw.decode('utf-8', 'replace').splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            e = json.loads(line)          # 尾帧可能被撕裂，容忍解析失败
        except Exception:
            continue
        if e.get('type') != 'user/message' or (e.get('seq') or 0) > seq:
            continue
        kind = (e.get('data') or {}).get('source', {}).get('kind')
        if kind == 'user':
            human = max(human, e['time'])
        elif kind == 'schedule':
            sched = max(sched, e['time'])
    return human, sched


def fmt(ms):
    return datetime.datetime.fromtimestamp(ms / 1000).strftime('%m-%d %H:%M') if ms else None


def main():
    healed = skipped = 0
    for sid in targets():
        cf = os.path.join(ROOT, 'storages/session_projcache/sessions', sid + '.json')
        if not os.path.exists(cf):
            continue
        rec = json.load(open(cf, encoding='utf-8'))
        row = rec['record']['rows'].get('sessionListMetadata')
        if not row:
            continue
        old = row['val'].get('lastPromptAt') or 0
        human, sched = fold(sid, row['seq'])
        if sched > old and sched > human:
            print(f'HEAL {sid[:8]} {fmt(old)} -> {fmt(sched)} (seq={row["seq"]}, human={fmt(human)})')
            if not DRY:
                os.makedirs(BK, exist_ok=True)
                open(os.path.join(BK, sid + '.json'), 'w', encoding='utf-8').write(json.dumps(rec, ensure_ascii=False))
                row['val']['lastPromptAt'] = sched
                json.dump(rec, open(cf, 'w', encoding='utf-8'), ensure_ascii=False)
            healed += 1
        else:
            skipped += 1
    print(f'{"(dry-run) " if DRY else ""}healed={healed} skipped={skipped}'
          + ('' if DRY or not healed else f' backups={BK}'))


if __name__ == '__main__':
    main()
