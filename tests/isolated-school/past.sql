-- A class to watch again and a picture to like, both of the day before the start and both made up, for the parts of the
-- website that were there before the questionnaire. Goes into a school of this version or the one before; twice is as once.
begin;

insert into class_sessions (class_id, date, slot, kind, lesson_id, starts_at, ends_at, dismissed_at, members)
select 1, '2026-12-22', 'evening', 'study', null, '2026-12-22 20:00+08', '2026-12-22 20:30+08', '2026-12-22 20:30+08',
       jsonb_build_array(jsonb_build_object('studentId', 1, 'displayName', '阿杰家的小鱼'))
where not exists (select from class_sessions where class_id = 1 and date = '2026-12-22' and slot = 'evening');

insert into attendance (session_id, student_id, first_seen_at)
select id, 1, starts_at from class_sessions where class_id = 1 and date = '2026-12-22' and slot = 'evening'
on conflict do nothing;

insert into class_events (session_id, seq, step, kind, payload, created_at)
select s.id, e.seq, e.step, e.payload ->> 'kind', e.payload, s.starts_at + e.after
from class_sessions s,
     (values
       (1, 'open', interval '0 minutes', '{"kind": "teacher", "text": "同学们好，这是一节编的自习课。"}'::jsonb),
       (2, 'segment-1', interval '5 minutes', '{"kind": "segment", "index": 1, "text": "第一段：先把今天的书翻开。"}'::jsonb),
       (3, 'segment-2', interval '15 minutes', '{"kind": "segment", "index": 2, "text": "第二段：再把不懂的地方圈出来。"}'::jsonb),
       (4, 'close', interval '29 minutes', '{"kind": "teacher", "text": "今天就到这里，下课。"}'::jsonb),
       (5, 'dismissal', interval '30 minutes', '{"kind": "dismissal"}'::jsonb)
     ) as e (seq, step, after, payload)
where s.class_id = 1 and s.date = '2026-12-22' and s.slot = 'evening'
  and not exists (select from class_events where session_id = s.id);

insert into art_pictures (student_id, date, word, category, pixels, created_at, revealed_at)
select 1, '2026-12-22', '太阳', '自然',
       string_agg(case when (x - 7.5) ^ 2 + (y - 7.5) ^ 2 < 30 then 'f4a261' else '8ecae6' end, '' order by y, x),
       '2026-12-22 12:00+08', '2026-12-22 20:00+08'
from generate_series(0, 15) as y, generate_series(0, 15) as x
where not exists (select from art_pictures where student_id = 1 and date = '2026-12-22')
having count(*) > 0;

commit;
