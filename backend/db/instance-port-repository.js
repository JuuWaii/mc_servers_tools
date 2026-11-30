export class InstancePortRepository {
  constructor(db) {
    this.db = db;
  }

  pending(instanceId) {
    return this.db.prepare(`SELECT instance_id AS instanceId, nonce, previous_port AS previousPort, target_port AS targetPort,
      previous_etag AS previousEtag, target_etag AS targetEtag, root_dev AS rootDev, root_ino AS rootIno
      FROM instance_port_change WHERE instance_id = ?`).get(instanceId);
  }

  pendingIds() {
    return this.db.prepare('SELECT instance_id AS instanceId FROM instance_port_change').all().map(row => row.instanceId);
  }

  prepare(change) {
    this.db.prepare(`INSERT INTO instance_port_change
      (instance_id, nonce, previous_port, target_port, previous_etag, target_etag, root_dev, root_ino)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(change.instanceId, change.nonce, change.previousPort,
      change.targetPort, change.previousEtag, change.targetEtag, change.rootDev, change.rootIno);
  }

  clear(change) {
    this.db.prepare('DELETE FROM instance_port_change WHERE instance_id = ? AND nonce = ?').run(change.instanceId, change.nonce);
  }

  hasProcess(instanceId) {
    return Boolean(this.db.prepare('SELECT 1 FROM instance_process WHERE instance_id = ?').get(instanceId));
  }

  updateStopped(instanceId, previousPort, targetPort, atMs) {
    return this.db.prepare(`UPDATE instance SET server_port = ?, updated_at_ms = ?
      WHERE id = ? AND server_port IS ? AND state = 'stopped' AND deleted_at_ms IS NULL
      AND NOT EXISTS (SELECT 1 FROM instance_process WHERE instance_id = instance.id)`).run(targetPort, atMs, instanceId, previousPort).changes === 1;
  }
}
