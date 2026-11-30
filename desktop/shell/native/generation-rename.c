/* Round94 private macOS exclusive whole-tree directory rename primitive.
 * Test-only; never packaged or linked into production.
 *
 * API:
 *   round94-rename <parent-path> <parent-dev> <parent-ino>
 *                  <source-name> <source-dev> <source-ino> <dest-name>
 *
 * Parent is opened O_DIRECTORY|O_NOFOLLOW, canonicalized, and verified against
 * caller-supplied dev/ino. Source must be a real directory with the expected
 * identity, on the same filesystem as parent. Destination must be absent; the
 * primitive uses renameatx_np(RENAME_EXCL), so it never overwrites. After the
 * move, destination identity is rechecked, source absence is checked, then the
 * parent directory is fsync'd. A move that succeeded but whose parent fsync
 * failed is reported as a distinct moved_fsync_failed result.
 *
 * Exit codes:
 *   0 moved; 1 filesystem/identity error; 2 usage; 3 parent unsafe/dev/ino;
 *   4 destination exists (eexist); 5 moved but parent fsync failed;
 *   6 alias/rejected name.
 */
#ifndef __APPLE__
#error "Round94 exclusive directory rename primitive is macOS-only (renameatx_np/RENAME_EXCL)"
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <unistd.h>

static void usage(void) {
  fprintf(stderr, "usage: round94-rename <source-parent-path> <source-parent-dev> <source-parent-ino> <source-name> <source-dev> <source-ino> <dest-parent-path> <dest-parent-dev> <dest-parent-ino> <dest-name>\n");
}
static int parse_u64(const char *s, unsigned long long *out) {
  if (s == NULL || *s == '\0') return 0;
  for (const char *p = s; *p; p++) if (*p < '0' || *p > '9') return 0;
  char *end = NULL;
  errno = 0;
  unsigned long long v = strtoull(s, &end, 10);
  if (errno != 0 || end == s || *end != '\0') return 0;
  *out = v;
  return 1;
}
static int valid_basename(const char *name) {
  if (name == NULL || *name == '\0' || strlen(name) > 255) return 0;
  if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
  return strchr(name, '/') == NULL && strchr(name, '\0') != NULL;
}
static int fail_json(const char *stage, int err) {
  printf("{\"result\":\"error\",\"stage\":\"%s\",\"errno\":%d}\n", stage, err);
  return 1;
}
static int open_parent(const char *parent_path, unsigned long long dev, unsigned long long ino,
                       const char *which, int *out_fd, struct stat *out_st) {
  int fd = open(parent_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (fd < 0) {
    printf("{\"result\":\"error\",\"stage\":\"%s-parent-open\",\"errno\":%d}\n", which, errno);
    return 3;
  }
  struct stat st;
  if (fstat(fd, &st) != 0) { int e = errno; close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-fstat\",\"errno\":%d}\n", which, e); return 3; }
  if (!S_ISDIR(st.st_mode)) { close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-not-directory\",\"errno\":%d}\n", which, ENOTDIR); return 3; }
  if ((unsigned long long)st.st_dev != dev || (unsigned long long)st.st_ino != ino) {
    close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-identity-mismatch\",\"errno\":%d}\n", which, ESTALE); return 3;
  }
  char resolved[PATH_MAX];
  if (realpath(parent_path, resolved) == NULL) { int e = errno; close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-realpath\",\"errno\":%d}\n", which, e); return 3; }
  if (strcmp(resolved, parent_path) != 0) { close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-not-canonical\",\"errno\":%d}\n", which, EINVAL); return 3; }
  char anchored[PATH_MAX];
  if (fcntl(fd, F_GETPATH, anchored) != 0 || strcmp(anchored, parent_path) != 0) {
    close(fd); printf("{\"result\":\"error\",\"stage\":\"%s-parent-anchor-mismatch\",\"errno\":%d}\n", which, ESTALE); return 3;
  }
  *out_fd = fd; *out_st = st;
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 11) { usage(); return 2; }
  const char *source_parent_path = argv[1];
  const char *source_name = argv[4];
  const char *dest_parent_path = argv[7];
  const char *dest_name = argv[10];
  unsigned long long source_parent_dev = 0, source_parent_ino = 0, source_dev = 0, source_ino = 0;
  unsigned long long dest_parent_dev = 0, dest_parent_ino = 0;
  if (!parse_u64(argv[2], &source_parent_dev) || !parse_u64(argv[3], &source_parent_ino)
      || !parse_u64(argv[5], &source_dev) || !parse_u64(argv[6], &source_ino)
      || !parse_u64(argv[8], &dest_parent_dev) || !parse_u64(argv[9], &dest_parent_ino)) {
    usage(); return 2;
  }
  if (!valid_basename(source_name) || !valid_basename(dest_name)) return 6;
  if (source_parent_path == NULL || source_parent_path[0] != '/'
      || dest_parent_path == NULL || dest_parent_path[0] != '/') return 3;

  int srcfd = -1, dstfd = -1, rc = 1;
  struct stat pst, dstpst, srcst, dstst, moved;
  rc = open_parent(source_parent_path, source_parent_dev, source_parent_ino, "source", &srcfd, &pst);
  if (rc != 0) goto done;
  rc = open_parent(dest_parent_path, dest_parent_dev, dest_parent_ino, "dest", &dstfd, &dstpst);
  if (rc != 0) goto done;
  if (pst.st_dev != dstpst.st_dev) { rc = fail_json("parents-cross-filesystem", EXDEV); goto done; }
  if (fstatat(srcfd, source_name, &srcst, AT_SYMLINK_NOFOLLOW) != 0) { rc = fail_json("stat-source", errno); goto done; }
  if (!S_ISDIR(srcst.st_mode)) { rc = fail_json("source-not-directory", ENOTDIR); goto done; }
  if ((unsigned long long)srcst.st_dev != source_dev || (unsigned long long)srcst.st_ino != source_ino) {
    rc = fail_json("source-identity-mismatch", ESTALE); goto done;
  }
  if (srcst.st_dev != pst.st_dev) { rc = fail_json("cross-filesystem", EXDEV); goto done; }
  if (srcfd == dstfd || (pst.st_dev == dstpst.st_dev && pst.st_ino == dstpst.st_ino)) {
    if (strcmp(source_name, dest_name) == 0) return 6; /* same parent + same name: alias */
  }
  if (fstatat(dstfd, dest_name, &dstst, AT_SYMLINK_NOFOLLOW) == 0) {
    printf("{\"result\":\"eexist\",\"sourceDev\":%llu,\"sourceIno\":%llu,\"destDev\":%llu,\"destIno\":%llu,\"errno\":%d}\n",
      (unsigned long long)srcst.st_dev, (unsigned long long)srcst.st_ino,
      (unsigned long long)dstst.st_dev, (unsigned long long)dstst.st_ino, EEXIST);
    rc = 4; goto done;
  }
  if (errno != ENOENT) { rc = fail_json("stat-destination", errno); goto done; }
  if (renameatx_np(srcfd, source_name, dstfd, dest_name, RENAME_EXCL) != 0) {
    if (errno == EEXIST) {
      printf("{\"result\":\"eexist\",\"sourceDev\":%llu,\"sourceIno\":%llu,\"errno\":%d}\n",
        (unsigned long long)srcst.st_dev, (unsigned long long)srcst.st_ino, EEXIST);
      rc = 4; goto done;
    }
    rc = fail_json("renameatx_np", errno); goto done;
  }
  if (fstatat(dstfd, dest_name, &moved, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISDIR(moved.st_mode) || moved.st_dev != srcst.st_dev || moved.st_ino != srcst.st_ino) {
    puts("{\"result\":\"rename_applied_identity_unproven\",\"moved\":true,\"stage\":\"destination\"}"); rc = 7; goto done;
  }
  if (fstatat(srcfd, source_name, &srcst, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
    puts("{\"result\":\"rename_applied_identity_unproven\",\"moved\":true,\"stage\":\"source\"}"); rc = 7; goto done;
  }
#ifdef MC001_R94_TEST_FSYNC_FAIL
  errno = EIO;
  printf("{\"result\":\"moved_fsync_failed\",\"moved\":true,\"fsyncOk\":false,\"which\":\"source\",\"sourceDev\":%llu,\"sourceIno\":%llu,\"destDev\":%llu,\"destIno\":%llu,\"errno\":%d}\n",
    (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino,
    (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino, errno);
  rc = 5; goto done;
#else
  if (fsync(srcfd) != 0) {
    int e = errno;
    printf("{\"result\":\"moved_fsync_failed\",\"moved\":true,\"fsyncOk\":false,\"which\":\"source\",\"sourceDev\":%llu,\"sourceIno\":%llu,\"destDev\":%llu,\"destIno\":%llu,\"errno\":%d}\n",
      (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino,
      (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino, e);
    rc = 5; goto done;
  }
  if (fsync(dstfd) != 0) {
    int e = errno;
    printf("{\"result\":\"moved_fsync_failed\",\"moved\":true,\"fsyncOk\":false,\"which\":\"dest\",\"sourceDev\":%llu,\"sourceIno\":%llu,\"destDev\":%llu,\"destIno\":%llu,\"errno\":%d}\n",
      (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino,
      (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino, e);
    rc = 5; goto done;
  }
#endif
  printf("{\"result\":\"moved\",\"moved\":true,\"sourceDev\":%llu,\"sourceIno\":%llu,\"destDev\":%llu,\"destIno\":%llu,\"sourceParentFsync\":true,\"destParentFsync\":true,\"exclusive\":true}\n",
    (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino,
    (unsigned long long)moved.st_dev, (unsigned long long)moved.st_ino);
  rc = 0;
done:
  if (srcfd >= 0) close(srcfd);
  if (dstfd >= 0 && dstfd != srcfd) close(dstfd);
  return rc;
}
