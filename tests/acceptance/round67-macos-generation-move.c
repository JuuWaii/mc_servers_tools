/* Round67 fixed-name macOS exclusive generation move harness.
 * No path arguments: operates only relative to inherited fd 3, which Node opens
 * for a fresh synthetic test root. Only four fixed mode strings are accepted.
 * Not linked/packaged into production. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <unistd.h>

#define FIXED_FD 3
#define OWNED_MARKER ".owner"
static const char OWNED_BYTES[] = "mc001-r67-owned-temp-v1\n";
static int print_eexist(const char *mode, const struct stat *src, const struct stat *dst) {
  printf("{\"mode\":\"%s\",\"result\":\"eexist\",\"srcIno\":%llu,\"srcDev\":%llu,\"dstIno\":%llu,\"dstDev\":%llu,\"errno\":%d}\n",
    mode, (unsigned long long)src->st_ino, (unsigned long long)src->st_dev,
    (unsigned long long)dst->st_ino, (unsigned long long)dst->st_dev, EEXIST);
  return 0;
}

static int check_owned_fd(void) {
  char pathbuf[PATH_MAX];
  if (fcntl(FIXED_FD, F_GETPATH, pathbuf) != 0) return 3;
  if (strncmp(pathbuf, "/private/tmp/mc001-r67-", sizeof("/private/tmp/mc001-r67-") - 1) != 0) return 3;
  int mfd = openat(FIXED_FD, OWNED_MARKER, O_RDONLY | O_NOFOLLOW);
  if (mfd < 0) return 3;
  struct stat st;
  char buf[sizeof(OWNED_BYTES)];
  ssize_t n = -1;
  int ok = 0;
  if (fstat(mfd, &st) == 0 && S_ISREG(st.st_mode) && st.st_nlink == 1
      && (st.st_mode & 0222) == 0 && st.st_size == (off_t)(sizeof(OWNED_BYTES) - 1)) {
    n = read(mfd, buf, sizeof(buf));
    ok = (n == (ssize_t)(sizeof(OWNED_BYTES) - 1) && memcmp(buf, OWNED_BYTES, sizeof(OWNED_BYTES) - 1) == 0);
  }
  close(mfd);
  return ok ? 0 : 3;
}

int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "exactly one fixed mode argument required\n"); return 2; }
  const char *mode = argv[1], *src = NULL, *dst = NULL;
  if (strcmp(mode, "old-to-oldgen") == 0) { src = "root"; dst = "oldgen"; }
  else if (strcmp(mode, "new-to-root") == 0) { src = "new"; dst = "root"; }
  else if (strcmp(mode, "rollback-root-to-new") == 0) { src = "root"; dst = "new"; }
  else if (strcmp(mode, "rollback-oldgen-to-root") == 0) { src = "oldgen"; dst = "root"; }
  else { fprintf(stderr, "unknown fixed mode\n"); return 2; }

  struct stat fdst, srcst, dstst;
  if (fstat(FIXED_FD, &fdst) != 0 || !S_ISDIR(fdst.st_mode)) { fprintf(stderr, "fd 3 is not a directory\n"); return 2; }
  if (check_owned_fd() != 0) { fprintf(stderr, "owned tmp marker/canonical prefix invalid\n"); return 3; }
  if (fstatat(FIXED_FD, src, &srcst, AT_SYMLINK_NOFOLLOW) != 0) { fprintf(stderr, "missing source %s\n", src); return 1; }
  if (!S_ISDIR(srcst.st_mode)) { fprintf(stderr, "source not directory\n"); return 1; }
  if (fstatat(FIXED_FD, dst, &dstst, AT_SYMLINK_NOFOLLOW) == 0) {
    /* No-clobber probe: destination exists; report and leave both inodes intact. */
    if (!S_ISDIR(dstst.st_mode)) { fprintf(stderr, "destination not directory\n"); return 1; }
    return print_eexist(mode, &srcst, &dstst);
  }
  if (errno != ENOENT) { fprintf(stderr, "destination stat failed: %s\n", strerror(errno)); return 1; }
  if (renameatx_np(FIXED_FD, src, FIXED_FD, dst, RENAME_EXCL) != 0) {
    if (errno == EEXIST) return print_eexist(mode, &srcst, &dstst);
    fprintf(stderr, "exclusive rename failed: %s\n", strerror(errno)); return 1;
  }
  if (fsync(FIXED_FD) != 0) { fprintf(stderr, "parent fsync failed\n"); return 1; }
  struct stat moved;
  if (fstatat(FIXED_FD, dst, &moved, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISDIR(moved.st_mode)
      || moved.st_ino != srcst.st_ino || moved.st_dev != srcst.st_dev) {
    fprintf(stderr, "inode identity not preserved\n"); return 1;
  }
  printf("{\"mode\":\"%s\",\"result\":\"moved\",\"srcIno\":%llu,\"srcDev\":%llu,\"dstIno\":%llu,\"dstDev\":%llu}\n",
    mode, (unsigned long long)srcst.st_ino, (unsigned long long)srcst.st_dev,
    (unsigned long long)moved.st_ino, (unsigned long long)moved.st_dev);
  return 0;
}
