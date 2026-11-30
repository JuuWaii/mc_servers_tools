// Unprivileged same-UID libproc adapter for the two ps queries used by the
// isolated acceptance harness. Never install on the application's PATH.
#include <errno.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <time.h>
#include <unistd.h>

static int identity(int pid, struct proc_bsdinfo *info) {
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == sizeof(*info)
        && info->pbi_uid == getuid();
}
static int task(int pid, struct proc_taskinfo *info) {
    return proc_pidinfo(pid, PROC_PIDTASKINFO, 0, info, sizeof(*info)) == sizeof(*info);
}
int main(int argc, char **argv) {
    if (argc != 5 || strcmp(argv[1], "-p") || strcmp(argv[3], "-o")) return 64;
    char *end = NULL;
    long parsed = strtol(argv[2], &end, 10);
    if (end == argv[2] || *end || parsed <= 0 || parsed > 2147483647L) return 64;
    int pid = (int)parsed;
    struct proc_bsdinfo a = {0};
    if (!identity(pid, &a)) return 1;
    if (strcmp(argv[4], "lstart=") == 0) {
        time_t sec = (time_t)a.pbi_start_tvsec;
        struct tm local;
        char text[128];
        if (!localtime_r(&sec, &local) || !strftime(text, sizeof(text), "%a %b %e %H:%M:%S %Y", &local)) return 1;
        puts(text);
        return 0;
    }
    if (strcmp(argv[4], "%cpu=,rss=") != 0) return 64;
    struct proc_taskinfo t0 = {0}, t1 = {0};
    struct proc_bsdinfo b = {0};
    struct timespec s0, s1, remaining = {0, 120000000};
    if (clock_gettime(CLOCK_MONOTONIC, &s0) || !task(pid, &t0)) return 1;
    while (nanosleep(&remaining, &remaining) != 0) if (errno != EINTR) return 1;
    if (!task(pid, &t1) || clock_gettime(CLOCK_MONOTONIC, &s1) || !identity(pid, &b)) return 1;
    if (a.pbi_start_tvsec != b.pbi_start_tvsec || a.pbi_start_tvusec != b.pbi_start_tvusec
        || t0.pti_total_user > t1.pti_total_user || t0.pti_total_system > t1.pti_total_system) return 1;
    double elapsed = (double)(s1.tv_sec - s0.tv_sec) * 1e9 + (double)(s1.tv_nsec - s0.tv_nsec);
    double active = (double)(t1.pti_total_user - t0.pti_total_user) + (double)(t1.pti_total_system - t0.pti_total_system);
    if (!(elapsed > 0) || t1.pti_resident_size == 0) return 1;
    printf("%.3f %llu\n", 100.0 * active / elapsed, (unsigned long long)(t1.pti_resident_size / 1024));
    return 0;
}
