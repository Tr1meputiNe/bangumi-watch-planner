import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { MediaFile } from '../shared/media.js';
import type { SyncRepository } from './types.js';

type Entry = { path: string; file: MediaFile };
const key = 'planner_vlc_clones_v1';

// Node's COPYFILE_FICLONE_FORCE returns ENOSYS on macOS. Use fclonefileat
// directly, with no byte-copy fallback. All mutations use verified directory
// descriptors. Pass names and metadata as JSON, never as shell commands.
const cloneOnMac = String.raw`
import ctypes, errno, itertools, json, os, stat, sys
root, before, wanted, retained, read_only = json.load(sys.stdin)
retained = set(retained)
dirs = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
clone = ctypes.CDLL(None, use_errno=True).fclonefileat
def directory(path):
    fd = os.open('/', dirs)
    try:
        for part in path.split('/')[1:]:
            if part in ('', '.', '..'): raise ValueError('Unsafe path')
            child = os.open(part, dirs, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except (ValueError, OSError):
        os.close(fd)
        raise
def folder_id(fd):
    s = os.fstat(fd)
    return [s.st_dev, s.st_ino]
def identity(folder, name):
    s = os.stat(name, dir_fd=folder, follow_symlinks=False)
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1: return None
    return [s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]

base = directory(root)
owner = os.fstat(base)
if owner.st_uid != os.geteuid() or owner.st_mode & 0o022:
    raise PermissionError('Unsafe VLC directory')
errors = []
after = []
owned = {}
folders = {}
wanted = {r['id']: r for r in sorted(wanted, key=lambda r: (r['subjectId'], r['stem'], r['id']))}
current = {}
legacy = {}
def problem(e):
    if e.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
        errors.append(e.errno)
        return True
    return False

for old in before:
    folder, name = old['folder'], old['name']
    if any('/' in p or p in ('', '.', '..') for p in (folder, name)): continue
    try:
        d = os.open(folder, dirs, dir_fd=base)
        try:
            fid = folder_id(d)
            if old.get('folderId'):
                if old['folderId'] != fid: continue
                owned[folder] = fid
                folders[old['subjectId'], old['title']] = folder
            signature = identity(d, name)
            if not signature or signature != old['signature']: continue
        finally: os.close(d)
    except OSError as e:
        if problem(e): after.append(old)
        continue
    current[old['id']] = old
    if old['ownedFolder'] and 'folderId' not in old:
        owned[folder] = fid
        legacy.setdefault(folder, []).append(old)

# The offline path ends here. Only current source ids with verified folders and file signatures qualify.
if read_only:
    verified = [old for key, old in current.items() if key in wanted and old.get('ownedFolder')
                and old.get('folderId') and old.get('subjectId') == wanted[key]['subjectId']]
    print(json.dumps(verified, separators=(',',':')))
    sys.exit(0)

def numbered(label):
    yield label
    for n in itertools.count(2): yield label + ' (' + str(n) + ')'

def subtitle(name, stems):
    return name.startswith(stems) and name.lower().endswith(('.ass','.ssa','.srt','.vtt'))

# Move only a complete, trusted export. RENAME_EXCL never replaces another
# directory. An unrelated user file forces the per-file fallback below.
rename = ctypes.CDLL(None, use_errno=True).renameatx_np
def migrate(folder, rows):
    row = wanted.get(rows[0]['id'])
    if not row: return
    key = row['subjectId'], row['title']
    if key in folders or folder != row['legacy']: return
    if any(wanted.get(r['id'], {}).get('legacy') != folder for r in rows): return
    d = os.open(folder, dirs, dir_fd=base)
    try:
        if folder_id(d) != owned[folder] or any(identity(d, r['name']) != r['signature'] for r in rows): return
        known = {r['name'] for r in rows}
        stems = tuple(os.path.splitext(n)[0] + '.' for n in known)
        for name in set(os.listdir(d)) - known:
            if not subtitle(name, stems) or not identity(d, name): return
        for target in numbered(row['title']):
            if rename(base, os.fsencode(folder), base, os.fsencode(target), 0x4) == 0: break
            err = ctypes.get_errno()
            if err != errno.EEXIST: raise OSError(err, os.strerror(err))
        owned[target] = owned.pop(folder)
        folders[key] = target
        for old in rows:
            old.update(folder=target, folderId=owned[target], subjectId=key[0], title=key[1], stem=os.path.splitext(old['name'])[0])
    finally: os.close(d)

for folder, rows in sorted(legacy.items()):
    try: migrate(folder, rows)
    except OSError as e: problem(e)

# Mixed folders stay in place. Carry only matching regular sidecars and
# never claim ownership of a user's subtitles or overwrite existing ones.
def carry_subtitles(old, dest, stem):
    prefix = os.path.splitext(old['name'])[0]
    d = os.open(old['folder'], dirs, dir_fd=base)
    try:
        if identity(d, old['name']) != old['signature']: return
        for name in os.listdir(d):
            if not subtitle(name, prefix + '.') or not identity(d, name): continue
            sub = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
            try:
                s = os.fstat(sub)
                if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1: continue
                if clone(sub, dest, os.fsencode(stem + name[len(prefix):]), 0) != 0:
                    err = ctypes.get_errno()
                    raise OSError(err, os.strerror(err))
            finally: os.close(sub)
    finally: os.close(d)

for row in wanted.values():
    key = row['subjectId'], row['title']
    old = current.get(row['id'])
    if old and old['folder'] == folders.get(key) and old.get('stem') == row['stem']:
        after.append(current.pop(row['id']))
        continue
    try:
        parent = directory(os.path.dirname(row['source']))
        try:
            src = os.open(os.path.basename(row['source']), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        finally: os.close(parent)
        try:
            s = os.fstat(src)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_size != row['size']: continue
            if key not in folders:
                for folder in numbered(row['title']):
                    try: os.mkdir(folder, mode=0o700, dir_fd=base)
                    except FileExistsError: continue
                    folders[key] = folder
                    break
            folder = folders[key]
            d = os.open(folder, dirs, dir_fd=base)
            try:
                fid = folder_id(d)
                if owned.setdefault(folder, fid) != fid: continue
                for stem in numbered(row['stem']):
                    name = stem + row['ext']
                    if clone(src, d, os.fsencode(name), 0) == 0: break
                    err = ctypes.get_errno()
                    if err != errno.EEXIST: raise OSError(err, os.strerror(err))
                signature = identity(d, name)
                if not signature: continue
                if old:
                    try: carry_subtitles(old, d, stem)
                    except OSError:
                        if identity(d, name) == signature: os.unlink(name, dir_fd=d)
                        continue
                after.append(dict(id=row['id'], folder=folder, name=name, signature=signature,
                    ownedFolder=True, folderId=owned[folder], subjectId=key[0], title=key[1], stem=row['stem']))
            finally: os.close(d)
        finally: os.close(src)
    except OSError as e: problem(e)

# Never discard a still-wanted clone until its replacement is available.
exported = {r['id'] for r in after}
for old in current.values():
    if old['id'] in retained or (old['id'] in wanted and old['id'] not in exported):
        after.append(old)
        continue
    try:
        d = os.open(old['folder'], dirs, dir_fd=base)
        try:
            if identity(d, old['name']) == old['signature']:
                os.unlink(old['name'], dir_fd=d)
        finally: os.close(d)
    except OSError as e:
        if problem(e): after.append(old)
for folder in owned.keys() - {r['folder'] for r in after}:
    try:
        d = os.open(folder, dirs, dir_fd=base)
        try:
            if folder_id(d) == owned[folder]: os.rmdir(folder, dir_fd=base)
        finally: os.close(d)
    except OSError: pass
print(json.dumps(after, separators=(',',':')))
if errors: print(errors[0])
`;

export function createVlcLibrary(root: string, repository: Pick<SyncRepository, 'getSetting' | 'setSetting'>) {
  return {
    async sync(entries: Iterable<Entry>, { retained = [], readOnly = false }: {
      retained?: string[]; readOnly?: boolean;
    } = {}): Promise<Map<string, string>> {
      if (process.platform !== 'darwin' || root === sep || resolve(root) !== root || await realpath(root) !== root) {
        throw new Error('VLC 目录必须是 Mac 上独立的真实绝对目录。');
      }
      const wanted = [];
      for (const { path, file } of entries) {
        const ext = extname(path).toLowerCase();
        if (!file.ready || resolve(path) !== path || path.startsWith(root + sep)
          || !Number.isSafeInteger(file.subjectId) || file.subjectId < 1
          || !Number.isFinite(file.episode) || file.episode <= 0 || !/^\.(mp4|m4v|mov|mkv|webm|ts|avi)$/.test(ext)) continue;
        const title = Array.from(file.title.normalize('NFC').replace(/[\p{Cc}/\\:]/gu, ' ').replace(/^[.\s]+/, '').trim()).slice(0, 55).join('') || '番剧';
        const legacy = title + ' [' + file.subjectId + ']';
        const stem = '第 ' + String(file.episode).padStart(2, '0') + ' 集';
        wanted.push({ id: file.id, source: path, subjectId: file.subjectId, title, legacy, stem, ext, size: file.size });
      }
      const previous = await repository.getSetting(key) ?? '[]';
      if (!wanted.length && previous === '[]') return new Map();
      const input = '[' + [JSON.stringify(root), previous, JSON.stringify(wanted), JSON.stringify(retained), readOnly].join(',') + ']';
      const [next, failure] = (await new Promise<string>((done, reject) => {
        // Keep nanosecond timestamps in the Python-generated JSON to avoid rounding them.
        const child = execFile('/usr/bin/python3', ['-I', '-S', '-c', cloneOnMac], {
          env: { LANG: 'en_US.UTF-8' }, timeout: 20_000, maxBuffer: 4 * 1024 * 1024
        }, (error, output) => error ? reject(error) : done(output.trim()));
        child.stdin?.on('error', reject).end(input);
      })).split('\n');
      if (!readOnly && next !== previous) await repository.setSetting(key, next);
      if (failure) throw new Error('VLC 目录同步部分失败，系统错误 ' + failure);
      const exports: { id: string; folder: string; name: string }[] = JSON.parse(next);
      return new Map(exports.map(row => [row.id, row.folder + '/' + row.name]));
    }
  };
}
