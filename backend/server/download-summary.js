function downloadProgress(task) {
  // A group with unknown length cannot be represented by its current file.
  // The outer archive is a separate file before the index has been inspected.
  const pack = task.pack !== undefined || task.packRate != null || task.files != null ||
    (task.kind === 'import.commit' && task.phase !== 'pack-download');
  const libraries = task.libraries !== undefined || task.libraryRate != null || task.phase === 'loader-libraries';
  if (pack && libraries) return;
  const scope = pack ? 'pack' : libraries ? 'libraries' : 'file';
  const group = scope === 'file' ? null : task[scope];
  if (!group && (pack || libraries || task.parallelProgress != null)) return;
  // bytes/total already cover the whole file, including all range workers.
  const receivedBytes = group ? group.receivedBytes : task.bytes;
  const totalBytes = group ? group.totalBytes : task.total;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      !Number.isSafeInteger(receivedBytes) || receivedBytes < 0 || receivedBytes > totalBytes) return;
  if (group?.verifiedBytes !== undefined && (!Number.isSafeInteger(group.verifiedBytes) ||
      group.verifiedBytes < 0 || group.verifiedBytes > receivedBytes)) return;
  return { scope, receivedBytes, totalBytes };
}

// Aggregate the in-memory view only. A partial sum would understate the
// actual rate when any transfer is still gathering its first samples.
export function summarizeDownloads(tasks) {
  let active = 0, waiting = 0, paused = 0, processing = 0;
  let rate = 0;
  let single;
  for (const task of tasks) {
    switch (task.state) {
      case 'downloading': {
        active++;
        single = active === 1 ? task : undefined;
        if (rate === null) break;
        const { meter, speed } = task.packRate ?? task.libraryRate ?? task;
        if ((meter !== 'active' && !(meter === 'stalled' && speed === 0)) ||
            !Number.isSafeInteger(speed) || speed < 0 || !Number.isSafeInteger(rate + speed)) {
          rate = null;
        } else {
          rate += speed;
        }
        break;
      }
      case 'waiting':
      case 'queued':
        waiting++;
        break;
      case 'paused':
        paused++;
        break;
      case 'preparing':
      case 'retrying':
      case 'verifying':
      case 'processing':
        processing++;
        break;
    }
  }
  const progress = single && downloadProgress(single);
  return { active, waiting, paused, processing, bytesPerSecond: active ? rate : null, ...(progress && { progress }) };
}
