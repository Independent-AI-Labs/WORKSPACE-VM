BEGIN IMMEDIATE;
INSERT OR IGNORE INTO project (id, worktree, vcs, name, icon_url, icon_url_override, icon_color, time_created, time_updated, time_initialized, sandboxes, commands)
    SELECT :canon, worktree, vcs, name, icon_url, icon_url_override, icon_color, time_created, time_updated, time_initialized, sandboxes, commands
    FROM project WHERE worktree = :root AND id <> :canon LIMIT 1;
UPDATE OR IGNORE session_v2 SET project_id = :canon WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
UPDATE OR IGNORE permission SET project_id = :canon WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
UPDATE OR IGNORE project_directory SET project_id = :canon WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
UPDATE OR IGNORE worktree SET project_id = :canon WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
DELETE FROM session_v2 WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
DELETE FROM permission WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
DELETE FROM project_directory WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
DELETE FROM worktree WHERE project_id IN (SELECT id FROM project WHERE worktree = :root AND id <> :canon);
DELETE FROM project WHERE worktree = :root AND id <> :canon;
COMMIT;
