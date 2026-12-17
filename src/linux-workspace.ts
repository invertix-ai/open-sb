// The E2B copy may be a minute older than the Boat disk. Compare both trees to the snapshot on return,
// including deletions, so reading a stale file never rolls back a newer Boat edit. Run as the workspace
// user. The manifest stays outside the agent's directory. Never follow a link in either tree.
export const workspaceFiles = String.raw`
import hashlib,json,os,stat,sys,uuid
from contextlib import contextmanager
from pathlib import Path

def fingerprint(path):
    try: mode=path.lstat().st_mode
    except FileNotFoundError: return None
    if stat.S_ISDIR(mode): return 'dir'
    if stat.S_ISLNK(mode): return 'link:'+os.readlink(path)
    if stat.S_ISFIFO(mode): return 'fifo:'+str(stat.S_IMODE(mode))
    if not stat.S_ISREG(mode): raise ValueError('Unexpected workspace entry')
    digest=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(1048576),b''): digest.update(chunk)
    return str(stat.S_IMODE(mode))+':'+digest.hexdigest()

def permissions(path):
    return stat.S_IMODE(path.lstat().st_mode)

def manifest(root,modes=None):
    if modes is not None: modes[str(root.relative_to(source))]=permissions(root)
    result={}
    for entry in root.iterdir():
        value=fingerprint(entry)
        result[entry.name]=manifest(entry,modes) if value=='dir' else value
    return result

@contextmanager
def writable_directory(path):
    # Renames need writable parents on both sides and, on Linux, a writable directory when moving it
    # between parents. Restore through the open descriptor even after the directory has moved.
    if path is None:
        yield
        return
    fd=os.open(path,os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        mode=stat.S_IMODE(info.st_mode)
        if mode & stat.S_IWUSR or info.st_uid!=os.geteuid():
            yield
        else:
            os.fchmod(fd,mode|stat.S_IWUSR)
            try: yield
            finally: os.fchmod(fd,mode)
    finally: os.close(fd)

def mode_changed(path):
    previous=modes.get(str(path.relative_to(source)))
    return previous is not None and permissions(path)!=previous

def merge(incoming,target,base,replace):
    with writable_directory(incoming), writable_directory(target):
        merge_entries(incoming,target,base,replace)
    # Check after both temporary write grants have been restored. Old manifests
    # lack modes, so keep destination permissions unless replacing the disk.
    if incoming is not None and (replace or mode_changed(incoming)):
        mode=permissions(incoming)
        if permissions(target)!=mode: target.chmod(mode)

def merge_entries(source,target,base,replace):
    # A deleted directory has no incoming tree. Visit its seeded children, leaving Boat-only additions alone.
    for name in set(base).union(os.listdir(source) if source is not None else ()):
        if name in ('.','..') or '/' in name: raise ValueError('Invalid workspace path')
        src=source/name if source is not None else None
        dst=target/name
        before=base.get(name)
        was='dir' if isinstance(before,dict) else before
        new=fingerprint(src) if src is not None else None
        if new==was and new!='dir' and not replace: continue
        old=fingerprint(dst)
        if new==old and new!='dir': continue
        if new is None:
            if old=='dir' and isinstance(before,dict):
                merge(None,dst,before,replace)
                if not os.listdir(dst): dst.rmdir()
            elif old is not None and old==was: dst.unlink()
            continue
        if new=='dir' and old=='dir':
            merge(src,dst,before if isinstance(before,dict) else {},replace)
            continue
        if new=='dir' and isinstance(before,dict) and not replace:
            if old is None:
                # Boat removed this tree. Restore only new or edited children, including new empty directories.
                dst.mkdir(mode=0o700)
                merge(src,dst,before,replace)
                if os.listdir(dst) or mode_changed(src): dst.chmod(permissions(src))
                else: dst.rmdir()
                continue
            current={}
            if manifest(src,current)==before and all(modes.get(k,v)==v for k,v in current.items()): continue
        if old is not None and (old!=was or old=='dir'):
            # Both sides changed. Keep the Boat version beside the incoming version, even for a type change.
            dst.rename(target/('.boat-'+uuid.uuid4().hex+'-'+name[:32]))
        elif new=='dir' and old is not None:
            # A directory cannot be renamed over an unchanged regular file or symlink.
            dst.unlink()
        if new=='dir':
            with writable_directory(src): src.replace(dst)
        else: src.replace(dst)

source,baseline=map(Path,sys.argv[1:3])
if len(sys.argv)==4:
    seed=json.loads(sys.argv[3])
    seed['modes']={}
    baseline.write_text(json.dumps([seed,manifest(source,seed['modes'])]))
else:
    target=Path(sys.argv[3])
    saved=json.loads(baseline.read_text()) if baseline.exists() else {}
    seed,base=saved if isinstance(saved,list) else (None,saved)
    modes=seed.get('modes',{}) if seed else {}
    replace=sys.argv[4]=='replace'
    if sys.argv[4]=='restore':
        disk=json.loads(sys.argv[5])
        # Only the same snapshot or a provably newer stop can supersede untouched seed files.
        # When ordering is unknown, preserve both versions on conflict.
        replace=not seed or (disk['id']!=seed['id'] and
            (disk['at'] is None or seed['at'] is None or disk['at']<=seed['at']))
    merge(source,target,base,replace)
`;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
// The trusted parent is on one filesystem. A replacement must have no interval in which the live
// path is absent. Unsupported filesystems fail the return and leave E2B authoritative.
const publish = String.raw`
import ctypes,os,sys
candidate,target=map(os.fsencode,sys.argv[1:])
if not os.path.lexists(target):
    os.rename(candidate,target)
else:
    libc=ctypes.CDLL(None,use_errno=True)
    if libc.renameat2(-100,candidate,-100,target,2): # AT_FDCWD, RENAME_EXCHANGE
        err=ctypes.get_errno()
        raise OSError(err,os.strerror(err))
`;

type Snapshot = { id: string; at: number | null };

// Interpolated paths are trusted configuration, never guest input. Keep them to literal shell words.
function absolute(path: string) {
  if (!/^([/][a-zA-Z0-9_][a-zA-Z0-9_.-]*)+$/.test(path)) throw new Error("Invalid absolute path");
  return path;
}

/** Commands for dedicated Linux guests only. The root is a trusted directory on one filesystem.
 * The workspace UID must be exclusive to this workspace. Pack stops its processes and merge kills
 * stale writers on the destination. The caller owns cleanup and must unfreeze after failure.
 * Each account must have a matching numeric primary group. See README for guest prerequisites. */
export function linuxWorkspace(config: {
  root: string;
  dedicatedUid: number;
  transportUid: number;
  exclude?: readonly string[];
}) {
  const { dedicatedUid: uid, transportUid: owner } = config;
  const exclude = [...(config.exclude ?? [])];
  if (uid === owner || ![uid, owner].every(n => Number.isInteger(n) && n > 0 && n < 4294967295))
    throw new Error("Expected distinct unprivileged user IDs");
  if (exclude.some(name => !/^[.]?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name))) throw new Error("Invalid exclusion");
  const root = absolute(config.root);
  function keyOf(path: string) {
    const key = path.slice(root.length + 1);
    if (!path.startsWith(root + "/") || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(key))
      throw new Error("Expected a direct workspace directory");
    return key;
  }
  const run = `setpriv --reuid=${uid} --regid=${uid} --clear-groups --no-new-privs`;
  const files = `${run} python3 -I -c ${quote(workspaceFiles)}`;
  const stage = `mkdir -m 755 -p ${root}; stage=$(mktemp -d ${root}/.transfer.XXXXXXXX); chown ${uid}:${uid} "$stage"`;

  // A failed extraction never exposes half a workspace. Only publish a seed to a newly created computer.
  // Boat prefixes system paths with __system__/. Select the requested folder before filtering
  // private files and fingerprinting the seed. Never descend through a link in an archive prefix.
  function seedCommand(archive: string, target: string, { folder: from, id, at }: Snapshot & { folder: string }) {
    absolute(archive);
    keyOf(target);
    const key = keyOf(from);
    return `sudo -n sh -ec ${quote(`${stage}; trap 'rm -rf "$stage" ${archive}' EXIT
exec 9<${root}
flock -x 9
[ ! -e ${target} ] || exit 0
${run} mkdir "$stage/tree"
${run} tar --no-same-owner --same-permissions -xf - -C "$stage/tree" < ${archive}
tree="$stage/tree"
for candidate in "$tree/__system__${from}" "$tree${from}" "$tree/${key}"; do
    if [ -d "$candidate" ] && [ "$(realpath "$candidate")" = "$candidate" ]; then
      tree="$candidate"
      break
    fi
done
${exclude.map(name => `${run} rm -rf "$tree/${name}"`).join("\n")}
${files} "$tree" "$stage/base" ${quote(JSON.stringify({ id, at }))}
# Stage under a stable name. If interrupted after installing the baseline, the
# pending tree prevents a later empty workspace from claiming that baseline.
# On retry discard the old baseline while its pending tree still excludes it.
rm -f ${target}.base
rm -rf ${target}.seeding
mv -T "$tree" ${target}.seeding
mv -T "$stage/base" ${target}.base
mv -Tn ${target}.seeding ${target}`)}`;
  }

  function packCommand(source: string, archive: string) {
    absolute(archive);
    const key = keyOf(source);
    return `sudo -n sh -ec ${quote(`test ! -L ${source}; test -d ${source}; pkill -STOP -u ${uid} || :
cd ${root}
set -- ${key}
if test -f ${key}.base && test ! -e ${key}.seeding; then set -- "$@" ${key}.base; fi
umask 077
tar ${exclude.map(name => `--exclude=${key}/${name}`).join(" ")} --numeric-owner -czf ${archive} "$@"
chown ${owner}:${owner} ${archive}`)}`;
  }

  // The first attempt saves the original, including an absent tree, under the E2B computer's key.
  // Even after a lost acknowledgement, a retry combines the latest E2B contents with that same
  // original. Hard links share file data only. merge replaces entries and only chmods directories.
  // Host attachment after the handoff retires the saved tree, never a timeout or a failed stop.
  function mergeCommand(archive: string, source: string, folders: string[], disk: "merge" | "replace" | Snapshot) {
    absolute(archive);
    const key = keyOf(source);
    if (!folders.length) throw new Error("Missing destination");
    for (const folder of folders) keyOf(folder);
    if (typeof disk === "string" && disk !== "merge" && disk !== "replace") throw new Error("Invalid merge mode");
    const mode = typeof disk === "string" ? disk : `restore ${quote(JSON.stringify(disk))}`;
    // Keep existing retry paths, but escape the scratch name. No source key can start with a dot.
    const savedKey = key === "work" ? ".original-work" : key;
    return `sudo -n sh -ec ${quote(`mkdir -m 755 -p ${root}
exec 9<${root}
flock -x 9
pkill -KILL -u ${uid} || :
# Unlink while open so a killed shell cannot strand a large upload under its unique attempt name.
exec 8<${archive}
rm -f ${archive}
target=${folders[0]}
for folder in ${folders.join(" ")}; do
    if [ -d "$folder" ] && [ ! -L "$folder" ]; then target=$folder; break; fi
done
test ! -L "$target"
state=${root}/.return-\${target##*/}
mkdir -p -m 711 "$state"
work="$state/work"
rm -rf "$work"
mkdir -m 711 "$work"
trap 'rm -rf "$work"' EXIT
stage="$work/incoming"
install -d -m 700 -o ${uid} -g ${uid} "$stage"
${run} tar --no-same-owner --same-permissions -xzf - -C "$stage" <&8
exec 8<&-
test -d "$stage/${key}" && test ! -L "$stage/${key}" || exit 1
test ! -L "$stage/${key}.base"
test ! -e "$stage/${key}.base" || test -f "$stage/${key}.base"
original="$state/${savedKey}"
if [ ! -d "$original" ]; then
    mkdir -m 700 "$work/save"
    if [ -d "$target" ]; then cp -alT "$target" "$work/save/tree"; fi
    mv -T "$work/save" "$original"
fi
if [ -d "$original/tree" ]; then
    cp -alT "$original/tree" "$work/next"
    ${files} "$stage/${key}" "$stage/${key}.base" "$work/next" ${mode}
else
    mv -T "$stage/${key}" "$work/next"
fi
sync -f "$work"
python3 -I -c ${quote(publish)} "$work/next" "$target"
sync -f "$target"`)}`;
  }

  function unfreezeCommand(archive: string) {
    return `sudo -n pkill -CONT -u ${uid} || :; rm -f ${absolute(archive)}`;
  }
  return { seedCommand, packCommand, mergeCommand, unfreezeCommand };
}
