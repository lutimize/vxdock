/* vxinit: the one file vxdock puts into every machine, at /.vxdock/vxinit.
 *
 * Freestanding and static, so it runs in an image with no libc, shell or tar.
 *
 *   vxinit now CMD ARG...    run CMD as docker's --init does: pass signals on, reap
 *                            what is orphaned, and say how CMD ended
 *   vxinit bare CMD ARG...   become CMD, for one that must be process 1
 *   vxinit wait now|bare ... the same once /.vxdock/go exists
 *   vxinit stay              hold the machine up (its command is run as an exec)
 *   vxinit sync              write what is only in memory to the disks
 *   vxinit unpack            write the entries read from stdin
 *   vxinit pack PATH         write PATH and what is under it to stdout as entries
 *   vxinit export            the same for /, without other filesystems
 *   vxinit kill N PID        send signal N to PID
 */
typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long u64;
typedef long i64;

enum { READ = 0, WRITE = 1, CLOSE = 3, SIGPROCMASK = 14, NANOSLEEP = 35, CLONE = 56, EXECVE = 59, EXIT = 60, WAIT4 = 61, KILL = 62, OPENAT = 257,
       MKDIRAT = 258, FCHOWNAT = 260, UNLINKAT = 263, LINKAT = 265, SYMLINKAT = 266, READLINKAT = 267,
       SIGTIMEDWAIT = 128, SYNC = 162, FCHMODAT = 268, FACCESSAT = 269, UTIMENSAT = 280, GETDENTS64 = 217, NEWFSTATAT = 262 };
enum { ENOENT = 2, EACCES = 13, EEXIST = 17, EINTR = 4 };
#define CWD (-100)
#define NOFOLLOW 0x100
#define GO "/.vxdock/go"
#define ENDED "/.vxdock/ended"
/* The kernel keeps KILL and STOP from process 1, so they are asked for by other numbers. */
enum { SIGCHLD = 17, SIGTERM = 15, ASKS_KILL = 64, ASKS_STOP = 63 };

static i64 sys(i64 n, i64 a, i64 b, i64 c, i64 d, i64 e) {
  i64 r;
  register i64 r10 __asm__("r10") = d;
  register i64 r8 __asm__("r8") = e;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8) : "rcx", "r11", "memory");
  return r;
}

void *memcpy(void *to, const void *from, u64 n) { u8 *t = to; const u8 *f = from; while (n--) *t++ = *f++; return to; }
void *memset(void *to, int c, u64 n) { u8 *t = to; while (n--) *t++ = (u8)c; return to; }
static u64 len(const char *s) { u64 n = 0; while (s[n]) n++; return n; }
static int same(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return *a == *b; }

static void put(int fd, const void *from, u64 n) {
  const u8 *p = from;
  while (n) {
    i64 w = sys(WRITE, fd, (i64)p, (i64)n, 0, 0);
    if (w == -EINTR) continue;
    if (w <= 0) sys(EXIT, 1, 0, 0, 0, 0);
    p += w; n -= (u64)w;
  }
}
static void say(const char *s) { put(2, s, len(s)); }
static __attribute__((noreturn)) void die(int code, const char *what, const char *why) {
  say("vxdock: "); say(what); say(": "); say(why); say("\n");
  for (;;) sys(EXIT, code, 0, 0, 0, 0);
}
/* Reads n bytes; false at an end of input before the first of them. */
static int take(void *to, u64 n) {
  u8 *p = to; u64 got = 0;
  while (got < n) {
    i64 r = sys(READ, 0, (i64)(p + got), (i64)(n - got), 0, 0);
    if (r == -EINTR) continue;
    if (r < 0 || (r == 0 && got)) die(1, "unpack", "the input is cut short");
    if (r == 0) return 0;
    got += (u64)r;
  }
  return 1;
}

struct times { i64 s, ns; };
static void nap(i64 ms) { struct times t = {0, ms * 1000000}; sys(NANOSLEEP, (i64)&t, 0, 0, 0, 0); }
static void reap(void) { while (sys(WAIT4, -1, 0, 1, 0, 0) > 0) {} }

static __attribute__((noreturn)) void become(char **argv, char **env) {
  static char at[4200];
  const char *name = argv[0], *path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  int slash = 0, denied = 0;
  for (const char *c = name; *c; c++) slash |= *c == '/';
  if (slash) {
    i64 r = sys(EXECVE, (i64)name, (i64)argv, (i64)env, 0, 0);
    die(r == -ENOENT ? 127 : 126, name, r == -ENOENT ? "no such file or directory" : "cannot be run");
  }
  for (char **e = env; *e; e++)
    if ((*e)[0] == 'P' && (*e)[1] == 'A' && (*e)[2] == 'T' && (*e)[3] == 'H' && (*e)[4] == '=') path = *e + 5;
  while (*path) {
    u64 n = 0;
    while (path[n] && path[n] != ':') n++;
    if (n && n + len(name) + 2 < sizeof at) {
      memcpy(at, path, n); at[n] = '/'; memcpy(at + n + 1, name, len(name) + 1);
      if (sys(EXECVE, (i64)at, (i64)argv, (i64)env, 0, 0) == -EACCES) denied = 1;
    }
    path += n + (path[n] == ':');
  }
  die(denied ? 126 : 127, name, denied ? "permission denied" : "executable file not found in $PATH");
}

static u32 decimal(char *to, u32 n) {
  char back[12];
  u32 many = 0, at = 0;
  do back[many++] = (char)('0' + n % 10); while (n /= 10);
  while (many) to[at++] = back[--many];
  return at;
}

/* How the command ended is written to the disk, for a daemon that was not there,
 * and then said in the log, for one that is. The disks are synced in between:
 * whoever hears it may take the machine down at once. */
static __attribute__((noreturn)) void over(int status) {
  u32 code = (status & 127) ? 128 + (u32)(status & 127) : (u32)(status >> 8) & 255;
  char said[40] = "\1vxdock ended ";
  u32 n = 14 + decimal(said + 14, code);
  said[n++] = '\n';
  i64 fd = sys(OPENAT, CWD, (i64)ENDED, 01 | 0100 | 01000 | 02000000, 0600, 0);
  if (fd >= 0) { sys(WRITE, fd, (i64)said + 14, n - 14, 0, 0); sys(CLOSE, fd, 0, 0, 0, 0); }
  sys(SYNC, 0, 0, 0, 0, 0);
  sys(WRITE, 1, (i64)said, n, 0, 0);
  for (;;) sys(EXIT, code, 0, 0, 0, 0);
}

static __attribute__((noreturn)) void supervise(char **argv, char **env) {
  u64 all = ~0UL, had = 0;
  sys(UNLINKAT, CWD, (i64)ENDED, 0, 0, 0);
  sys(SIGPROCMASK, 0, (i64)&all, (i64)&had, 8, 0);
  i64 child = sys(CLONE, SIGCHLD, 0, 0, 0, 0);
  if (child < 0) die(126, argv[0], "no process can be made");
  if (child == 0) {
    sys(SIGPROCMASK, 2, (i64)&had, 0, 8, 0);
    become(argv, env);
  }
  for (;;) {
    i64 got = sys(SIGTIMEDWAIT, (i64)&all, 0, 0, 8, 0);
    if (got == SIGCHLD) {
      int status;
      for (i64 pid; (pid = sys(WAIT4, -1, (i64)&status, 1, 0, 0)) > 0;) if (pid == child) over(status);
    } else if (got > 0) sys(KILL, child, got == ASKS_KILL ? 9 : got == ASKS_STOP ? 19 : got, 0, 0, 0);
  }
}

static void stay(void) {
  u64 all = ~0UL;
  sys(SIGPROCMASK, 0, (i64)&all, 0, 8, 0);
  for (;;) {
    i64 got = sys(SIGTIMEDWAIT, (i64)&all, 0, 0, 8, 0);
    if (got == SIGCHLD) reap();
    if (got == SIGTERM) return;
  }
}

/* One entry; the name, the link and the bytes come after it. */
struct entry { u8 type, pad[3]; u32 mode, uid, gid; u64 mtime, size; u32 name, link; };
struct stat { u64 dev, ino, nlink; u32 mode, uid, gid, pad; u64 rdev; i64 size, blksize, blocks; struct times a, m, c; i64 unused[3]; };
static char name[8192], target[8192];
static u8 bytes[1 << 16];

static void parents(char *path) {
  for (char *c = path + 1; *c; c++)
    if (*c == '/') { *c = 0; sys(MKDIRAT, CWD, (i64)path, 0755, 0, 0); *c = '/'; }
}

static void unpack(void) {
  struct entry e;
  for (;;) {
    /* The last entry has no type. Without it, not everything came. */
    if (!take(&e, sizeof e)) die(1, "unpack", "the input is cut short");
    if (!e.type) return;
    if (e.name >= sizeof name || e.link >= sizeof target) die(1, "unpack", "a name is too long");
    if (e.name) take(name, e.name);
    if (e.link) take(target, e.link);
    name[e.name] = target[e.link] = 0;
    parents(name);
    i64 r = 0;
    int kept = 0;
    if (e.type == 'd') {
      r = sys(MKDIRAT, CWD, (i64)name, 0755, 0, 0);
      struct stat s;
      /* What is there stays what it is when it leads to a directory: /bin -> usr/bin. */
      if (r == -EEXIST && sys(NEWFSTATAT, CWD, (i64)name, (i64)&s, 0, 0) == 0 && (s.mode & 0170000) == 0040000) r = 0, kept = 1;
    } else {
      sys(UNLINKAT, CWD, (i64)name, 0, 0, 0);
      if (e.type == 'l') r = sys(SYMLINKAT, (i64)target, CWD, (i64)name, 0, 0);
      else if (e.type == 'h') r = sys(LINKAT, CWD, (i64)target, CWD, (i64)name, 0);
      else {
        i64 fd = r = sys(OPENAT, CWD, (i64)name, 01 | 0100 | 0200 | 02000000, 0600, 0);
        for (u64 left = e.size; left;) {
          u64 n = left < sizeof bytes ? left : sizeof bytes;
          take(bytes, n);
          if (fd >= 0) put((int)fd, bytes, n);
          left -= n;
        }
        if (fd >= 0) sys(CLOSE, fd, 0, 0, 0, 0);
      }
    }
    if (r < 0) die(1, name, r == -EEXIST ? "is there already, and is something else" : "cannot be made");
    if (e.type == 'h' || kept) continue;
    sys(FCHOWNAT, CWD, (i64)name, e.uid, e.gid, NOFOLLOW);
    if (e.type != 'l') sys(FCHMODAT, CWD, (i64)name, e.mode & 07777, 0, 0);
    struct times t[2] = {{(i64)e.mtime, 0}, {(i64)e.mtime, 0}};
    sys(UTIMENSAT, CWD, (i64)name, (i64)t, NOFOLLOW, 0);
  }
}

/* name holds the path; what is sent begins at `from` in it. */
static void pack(u64 from, u64 only, int top) {
  struct stat s;
  if (sys(NEWFSTATAT, CWD, (i64)name, (i64)&s, NOFOLLOW, 0) < 0) { if (top) die(1, name, "no such file or directory"); return; }
  u32 kind = s.mode & 0170000;
  struct entry e = {0};
  e.mode = s.mode & 07777; e.uid = s.uid; e.gid = s.gid; e.mtime = (u64)s.m.s;
  e.name = (u32)(len(name) - from);
  i64 fd = -1;
  if (kind == 0040000) e.type = 'd';
  else if (kind == 0120000) {
    i64 n = sys(READLINKAT, CWD, (i64)name, (i64)target, sizeof target, 0);
    if (n < 0) return;
    e.type = 'l'; e.link = (u32)n;
  } else if (kind == 0100000) {
    fd = sys(OPENAT, CWD, (i64)name, 02000000, 0, 0);
    if (fd < 0) die(1, name, "cannot be read");
    e.type = 'f'; e.size = (u64)s.size;
  } else return;
  put(1, &e, sizeof e); put(1, name + from, e.name); put(1, target, e.link);
  if (e.type == 'f') {
    /* Exactly the size that was said, even if the file changes under this. */
    for (u64 left = e.size; left;) {
      u64 most = left < sizeof bytes ? left : sizeof bytes;
      i64 n = sys(READ, fd, (i64)bytes, (i64)most, 0, 0);
      if (n == -EINTR) continue;
      if (n <= 0) { memset(bytes, 0, most); n = (i64)most; }
      put(1, bytes, (u64)n); left -= (u64)n;
    }
    sys(CLOSE, fd, 0, 0, 0, 0);
  }
  if (e.type != 'd' || (only && s.dev != only)) return;
  fd = sys(OPENAT, CWD, (i64)name, 0200000 | 02000000, 0, 0);
  if (fd < 0) return;
  u8 found[2048];
  u64 end = len(name);
  for (i64 n; (n = sys(GETDENTS64, fd, (i64)found, sizeof found, 0, 0)) > 0;)
    for (i64 at = 0; at < n;) {
      const char *is = (const char *)found + at + 19;
      at += *(unsigned short *)(found + at + 16);
      if (same(is, ".") || same(is, "..") || (only && end == 1 && (same(is, ".vxdock") || same(is, "virtax") || same(is, "lost+found")))) continue;
      u64 slash = name[end - 1] != '/';
      if (end + slash + len(is) + 1 >= sizeof name) continue;
      name[end] = '/';
      memcpy(name + end + slash, is, len(is) + 1);
      pack(from, only, 0);
      name[end] = 0;
    }
  sys(CLOSE, fd, 0, 0, 0, 0);
}

__attribute__((used)) static void begin(u64 *sp) {
  int argc = (int)sp[0];
  char **argv = (char **)(sp + 1), **env = argv + argc + 1;
  const char *what = argc > 1 ? argv[1] : "";
  if (same(what, "wait") && argc > 3) {
    while (sys(FACCESSAT, CWD, (i64)GO, 0, 0, 0) < 0) { reap(); nap(5); }
    argv++; argc--;
    what = argv[1];
  }
  if (same(what, "now") && argc > 2) supervise(argv + 2, env);
  if (same(what, "bare") && argc > 2) become(argv + 2, env);
  if (same(what, "sync")) { sys(SYNC, 0, 0, 0, 0, 0); sys(EXIT, 0, 0, 0, 0, 0); }
  if (same(what, "stay")) { stay(); sys(EXIT, 0, 0, 0, 0, 0); }
  if (same(what, "unpack")) { unpack(); sys(EXIT, 0, 0, 0, 0, 0); }
  if (same(what, "pack") && argc > 2 && len(argv[2]) < sizeof name) {
    memcpy(name, argv[2], len(argv[2]) + 1);
    u64 from = len(name);
    while (from && name[from - 1] != '/') from--;
    pack(from, 0, 1);
    sys(EXIT, 0, 0, 0, 0, 0);
  }
  if (same(what, "export")) {
    struct stat s;
    memcpy(name, "/", 2);
    sys(NEWFSTATAT, CWD, (i64)name, (i64)&s, 0, 0);
    pack(1, s.dev, 1);
    sys(EXIT, 0, 0, 0, 0, 0);
  }
  if (same(what, "kill") && argc > 3) {
    i64 n[2] = {0, 0};
    for (int i = 0; i < 2; i++) for (const char *c = argv[2 + i]; *c >= '0' && *c <= '9'; c++) n[i] = n[i] * 10 + (*c - '0');
    if (n[1] < 1 || sys(KILL, n[1], n[0], 0, 0, 0) < 0) die(1, argv[3], "cannot be signalled");
    sys(EXIT, 0, 0, 0, 0, 0);
  }
  die(2, "vxinit", "[wait] now|bare CMD..., stay, unpack, pack PATH, export or kill N PID");
}

__asm__(".globl _start\n_start:\n  xor %ebp,%ebp\n  mov %rsp,%rdi\n  and $-16,%rsp\n  call begin\n");
