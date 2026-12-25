/*
 * A network drive that stops answering, for Electron on Linux (LD_PRELOAD).
 *
 * Every file operation below DRIVE_DIR waits for as long as the first byte of DRIVE_CONTROL
 * is '1', in the thread that called it, as a system call on a dead SMB or NFS mount does.
 * With '2' only reads of files wait: the computer still answers for names that it remembers.
 * With '3' only writes wait, so that a database hangs in the middle of a commit. With '4'
 * nothing hangs, but every operation takes 200 ms longer. With '5' only renaming waits.
 * While the second byte is '1', what the main thread of the browser process does there is
 * written to DRIVE_LOG: that thread must stay away from the files.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

static const char *dir;
static size_t dir_length;
static const volatile char *control;

__attribute__((constructor)) static void start(void) {
  dir = getenv("DRIVE_DIR");
  const char *file = getenv("DRIVE_CONTROL");
  if (dir == NULL || file == NULL) return;
  dir_length = strlen(dir);
  int fd = syscall(SYS_openat, AT_FDCWD, file, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return;
  void *map = mmap(NULL, 2, PROT_READ, MAP_SHARED, fd, 0);
  if (map != MAP_FAILED) control = map;
}

static int is_below(const char *path) {
  return strncmp(path, dir, dir_length) == 0 && (path[dir_length] == '/' || path[dir_length] == 0);
}

static void visit(const char *operation, const char *path) {
  if (control[1] == '1' && syscall(SYS_gettid) == getpid()) {
    const char *log = getenv("DRIVE_LOG");
    int fd = log == NULL ? -1 : syscall(SYS_openat, AT_FDCWD, log, O_WRONLY | O_APPEND | O_CREAT, 0600);
    if (fd >= 0) {
      char line[PATH_MAX + 64];
      int length = snprintf(line, sizeof line, "%d %s %s\n", getpid(), operation, path);
      syscall(SYS_write, fd, line, length);
      syscall(SYS_close, fd);
    }
  }
  const struct timespec pause = {0, 20 * 1000 * 1000}, delay = {0, 200 * 1000 * 1000};
  if (control[0] == '4') syscall(SYS_nanosleep, &delay, NULL);
  while (control[0] == '1' || (control[0] == '2' && strcmp(operation, "read") == 0) ||
         (control[0] == '3' && strstr(operation, "write") != NULL) ||
         (control[0] == '5' && strcmp(operation, "rename") == 0))
    syscall(SYS_nanosleep, &pause, NULL);
}

static void on_path(const char *operation, const char *path) {
  if (control == NULL || path == NULL || (control[0] == '0' && control[1] != '1')) return;
  if (is_below(path)) visit(operation, path);
}

static void on_fd(const char *operation, int fd) {
  if (control == NULL || fd < 0 || (control[0] == '0' && control[1] != '1')) return;
  char link[40], path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t length = syscall(SYS_readlinkat, AT_FDCWD, link, path, sizeof path - 1);
  if (length <= 0) return;
  path[length] = 0;
  if (is_below(path)) visit(operation, path);
}

#define REAL(name) \
  static __typeof__(&name) real; \
  if (real == NULL) real = (__typeof__(&name))dlsym(RTLD_NEXT, #name)

#define ON_PATH(result, name, parameters, path, arguments) \
  result name parameters { REAL(name); on_path(#name, path); return real arguments; }
#define ON_FD(result, name, parameters, fd, arguments) \
  result name parameters { REAL(name); on_fd(#name, fd); return real arguments; }

struct stat64;
struct statfs64;
struct statvfs64;
struct dirent64;
int stat64(const char *, struct stat64 *);
int lstat64(const char *, struct stat64 *);
int fstat64(int, struct stat64 *);
int statfs64(const char *, struct statfs64 *);
int statvfs64(const char *, struct statvfs64 *);

ON_PATH(int, stat64, (const char *p, struct stat64 *s), p, (p, s))
ON_PATH(int, lstat64, (const char *p, struct stat64 *s), p, (p, s))
ON_PATH(int, statfs64, (const char *p, struct statfs64 *s), p, (p, s))
ON_PATH(int, statvfs64, (const char *p, struct statvfs64 *s), p, (p, s))
ON_PATH(int, access, (const char *p, int m), p, (p, m))
ON_PATH(int, unlink, (const char *p), p, (p))
ON_PATH(int, mkdir, (const char *p, mode_t m), p, (p, m))
ON_PATH(int, rename, (const char *p, const char *q), is_below(p) ? p : q, (p, q))
ON_PATH(ssize_t, readlink, (const char *p, char *b, size_t n), p, (p, b, n))
ON_PATH(char *, realpath, (const char *p, char *b), p, (p, b))
ON_PATH(int, rmdir, (const char *p), p, (p))
ON_PATH(DIR *, opendir, (const char *p), p, (p))
ON_FD(int, fstat64, (int f, struct stat64 *s), f, (f, s))
ON_FD(int, fsync, (int f), f, (f))
ON_FD(int, fdatasync, (int f), f, (f))
ON_FD(int, ftruncate64, (int f, off64_t n), f, (f, n))
ON_FD(ssize_t, read, (int f, void *b, size_t n), f, (f, b, n))
ON_FD(ssize_t, write, (int f, const void *b, size_t n), f, (f, b, n))
ON_FD(ssize_t, pread64, (int f, void *b, size_t n, off64_t o), f, (f, b, n, o))
ON_FD(ssize_t, pwrite64, (int f, const void *b, size_t n, off64_t o), f, (f, b, n, o))
ON_FD(void *, mmap64, (void *a, size_t n, int p, int g, int f, off64_t o), f, (a, n, p, g, f, o))

int open64(const char *path, int flags, ...) {
  REAL(open64);
  va_list rest;
  va_start(rest, flags);
  mode_t mode = va_arg(rest, mode_t);
  va_end(rest);
  on_path("open", path);
  return real(path, flags, mode);
}

int fcntl64(int fd, int command, ...) {
  REAL(fcntl64);
  va_list rest;
  va_start(rest, command);
  void *argument = va_arg(rest, void *);
  va_end(rest);
  if (command == F_SETLK || command == F_SETLKW || command == F_GETLK) on_fd("lock", fd);
  return real(fd, command, argument);
}

/* libuv asks for statx and others this way. */
long syscall(long number, ...) {
  static long (*real)(long, ...);
  if (real == NULL) real = (long (*)(long, ...))dlsym(RTLD_NEXT, "syscall");
  va_list rest;
  va_start(rest, number);
  long a = va_arg(rest, long), b = va_arg(rest, long), c = va_arg(rest, long);
  long d = va_arg(rest, long), e = va_arg(rest, long), f = va_arg(rest, long);
  va_end(rest);
  if (number == SYS_statx) {
    const char *path = (const char *)b;
    if (path != NULL && path[0] == 0) on_fd("statx", (int)a);
    else on_path("statx", path);
  }
  return real(number, a, b, c, d, e, f);
}
