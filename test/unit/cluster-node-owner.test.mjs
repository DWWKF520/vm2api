import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ClusterNodesRepo } from '../../src/lib/db/repos/cluster-nodes-repo.mjs'
import { ClusterManager } from '../../src/lib/cluster/cluster-manager.mjs'

const NODE = {
  id: 'node-a',
  label: 'Node A',
  host: 'node-a.example.test',
  port: 22,
  username: 'operator',
  auth_type: 'password',
  password: 'password-a',
  private_key: null,
  passphrase: null,
  host_key_alg: 'ssh-ed25519',
  host_key_sha256: 'SHA256:original-fingerprint',
  jump_node_id: null,
}

function setupRepo(t) {
  const db = new DatabaseSync(':memory:')
  for (const file of ['026_cluster_nodes.sql', '081_cluster_node_owner.sql']) {
    db.exec(fs.readFileSync(new URL(`../../src/lib/db/migrations/${file}`, import.meta.url), 'utf8'))
  }
  t.after(() => db.close())
  return new ClusterNodesRepo(db)
}

function setupManager(t) {
  const repo = setupRepo(t)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-node-owner-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const manager = new ClusterManager({ repo, dataDir })
  return { repo, manager }
}

test('repo setOwner binds and revokes the manager of a node without touching secrets or updated_at', (t) => {
  const repo = setupRepo(t)
  const node = repo.insert(NODE, '2020-01-01T00:00:00.000Z')
  assert.equal(node.owner_user_id, null)

  assert.equal(repo.setOwner(node.id, 'user-1'), true)
  const bound = repo.get(node.id)
  assert.equal(bound.owner_user_id, 'user-1')
  assert.equal(bound.updated_at, node.updated_at)
  assert.deepEqual(repo.getSecrets(node.id), { password: NODE.password, privateKey: null, passphrase: null })

  assert.equal(repo.setOwner(node.id, ''), true)
  assert.equal(repo.get(node.id).owner_user_id, null)
  assert.equal(repo.setOwner('missing', 'user-1'), false)
})

test('setNodeOwner applies to every node with the same cluster label only', (t) => {
  const { repo, manager } = setupManager(t)
  repo.insert(NODE)
  repo.insert({ ...NODE, id: 'node-b', host: 'node-b.example.test' })
  repo.insert({ ...NODE, id: 'node-c', label: 'Other', host: 'node-c.example.test' })

  const items = manager.setNodeOwner('node-a', 'user-1')
  assert.deepEqual(items.map((n) => n.id).sort(), ['node-a', 'node-b'])
  assert.equal(manager.nodeManagerOf('node-a'), 'user-1')
  assert.equal(manager.nodeManagerOf('node-b'), 'user-1')
  assert.equal(manager.nodeManagerOf('node-c'), null)

  // 解绑
  manager.setNodeOwner('node-b', null)
  assert.equal(manager.nodeManagerOf('node-a'), null)
  assert.equal(manager.nodeManagerOf('node-b'), null)

  // 不存在的节点
  assert.throws(() => manager.setNodeOwner('missing', 'user-1'), { code: 'node_not_found' })
  assert.equal(manager.nodeManagerOf('missing'), null)
})
