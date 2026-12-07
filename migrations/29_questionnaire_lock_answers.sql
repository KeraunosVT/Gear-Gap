-- 29_questionnaire_lock_answers.sql — a questionnaire whose answers are final.
--
-- questionnaires.lock_answers: when true, each member answers once and can't
-- change it. "Fill in" again says it's already answered, and saving never
-- replaces an earlier response. The primary key on questionnaire_responses
-- (questionnaire_id, discord_id) is what makes it once even when two forms
-- arrive at the same moment: the second insert is refused.
--
-- Off by default, so every questionnaire made before this behaves as it did:
-- answers can be changed until it closes.
--
-- Run this BEFORE officers tick "Answers are final" on the Polls page. Until
-- then, posting one with it ticked is refused with "needs migration 29";
-- everything else works.
--
-- Safe to re-run. Run this in the Supabase SQL editor, then run verify.sql.

alter table questionnaires add column if not exists lock_answers boolean not null default false;
