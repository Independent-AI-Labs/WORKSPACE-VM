-- A session's todos in the order that OpenCode shows them.
SELECT content, status, priority FROM todo WHERE session_id = ? ORDER BY position;
