/* macOS capability probe, never linked to the product. No path arguments:
 * operates only on empty directories it creates beneath a unique /private/tmp root. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "line %d: %s: %s\n", __LINE__, #expr, strerror(errno)); goto done; } } while (0)
int main(int argc, char **argv) {
  (void)argv;
  if (argc != 1) return 2;
  char root[] = "/private/tmp/mc001-r65-rename-XXXXXX";
  if (!mkdtemp(root)) return 2;
  int fd = -1, rc = 1;
  struct stat before, occupied, from_after, to_after, moved;
  fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  CHECK(fd >= 0);
  CHECK(mkdirat(fd, "source", 0700) == 0);
  CHECK(mkdirat(fd, "occupied", 0700) == 0);
  CHECK(fstatat(fd,"source",&before,AT_SYMLINK_NOFOLLOW)==0);
  CHECK(fstatat(fd,"occupied",&occupied,AT_SYMLINK_NOFOLLOW)==0);
  errno=0;
  CHECK(renameatx_np(fd,"source",fd,"occupied",RENAME_EXCL)==-1 && errno==EEXIST);
  CHECK(fstatat(fd,"source",&from_after,AT_SYMLINK_NOFOLLOW)==0 && from_after.st_ino==before.st_ino && from_after.st_dev==before.st_dev);
  CHECK(fstatat(fd,"occupied",&to_after,AT_SYMLINK_NOFOLLOW)==0 && to_after.st_ino==occupied.st_ino && to_after.st_dev==occupied.st_dev);
  CHECK(renameatx_np(fd,"source",fd,"absent",RENAME_EXCL)==0);
  CHECK(fsync(fd)==0);
  CHECK(fstatat(fd,"source",&from_after,AT_SYMLINK_NOFOLLOW)==-1 && errno==ENOENT);
  CHECK(fstatat(fd,"absent",&moved,AT_SYMLINK_NOFOLLOW)==0 && S_ISDIR(moved.st_mode) && moved.st_ino==before.st_ino && moved.st_dev==before.st_dev);
  rc=0;
done:
  if (fd>=0) {
    /* These fixed names are strictly below the verified freshly-owned directory fd. */
    if (unlinkat(fd,"source",AT_REMOVEDIR)!=0 && errno!=ENOENT) rc=1;
    if (unlinkat(fd,"occupied",AT_REMOVEDIR)!=0 && errno!=ENOENT) rc=1;
    if (unlinkat(fd,"absent",AT_REMOVEDIR)!=0 && errno!=ENOENT) rc=1;
    close(fd);
  }
  if (strncmp(root,"/private/tmp/mc001-r65-rename-",sizeof("/private/tmp/mc001-r65-rename-")-1)!=0 || rmdir(root)!=0) rc=1;
  if (rc==0) puts("{\"exclusiveRename\":true,\"existingTargetRejected\":true,\"inodesPreserved\":true,\"parentFsync\":true,\"testRootRemoved\":true,\"powerLossTested\":false}");
  return rc;
}
