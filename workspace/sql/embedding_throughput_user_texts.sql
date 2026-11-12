SELECT json_extract(p.data, '$.text') AS text
FROM part p
JOIN message m ON m.id = p.message_id
WHERE json_extract(m.data, '$.role') = 'user'
  AND json_extract(p.data, '$.type') = 'text'
  AND length(json_extract(p.data, '$.text')) BETWEEN ? AND ?
ORDER BY p.time_created DESC
LIMIT ?