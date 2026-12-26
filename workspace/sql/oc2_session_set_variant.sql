UPDATE session_v2 SET model = json_set(model, '$.variant', :variant) WHERE id = :sid;
