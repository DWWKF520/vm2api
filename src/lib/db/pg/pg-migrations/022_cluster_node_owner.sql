-- 022_cluster_node_owner — delegate a cluster node to a manager.
--
-- owner_user_id is the panel user the node was handed to; NULL keeps the node
-- platform-owned. Like the platform column this is not a connection edit, so it
-- does not touch updated_at.

ALTER TABLE cluster_nodes ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
