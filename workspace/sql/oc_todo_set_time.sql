-- Save a todo's new elapsed time, but only while the todo still has the content the timer read.
UPDATE todo SET content = ?, time_updated = ? WHERE session_id = ? AND position = ? AND content = ?;
