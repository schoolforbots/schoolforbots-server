SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;
CREATE TYPE public.division AS ENUM (
    'primary',
    'junior',
    'senior'
);
CREATE TYPE public.slot AS ENUM (
    'morning',
    'afternoon',
    'evening'
);
CREATE TYPE public.student_status AS ENUM (
    'pending',
    'waitlisted',
    'active',
    'suspended',
    'dropped',
    'expelled'
);
SET default_tablespace = '';
SET default_table_access_method = heap;
CREATE TABLE public.admin_accounts (
    id integer NOT NULL,
    name text NOT NULL,
    roles text[] NOT NULL,
    password_hash text NOT NULL,
    totp_secret text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    credentials_set_at timestamp with time zone NOT NULL,
    last_login_at timestamp with time zone,
    disabled_at timestamp with time zone,
    CONSTRAINT admin_accounts_name_check CHECK (((name ~ '^[a-z][a-z0-9]{1,31}$'::text) AND (name <> 'admin'::text))),
    CONSTRAINT admin_accounts_roles_check CHECK (((cardinality(roles) >= 1) AND (roles <@ ARRAY['board'::text, 'ops'::text, 'teach'::text, 'cs'::text, 'maintain'::text])))
);
CREATE SEQUENCE public.admin_accounts_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.admin_accounts_id_seq OWNED BY public.admin_accounts.id;
CREATE TABLE public.admin_actions (
    id bigint NOT NULL,
    at timestamp with time zone NOT NULL,
    account_id integer,
    account_name text NOT NULL,
    action text NOT NULL,
    target_kind text NOT NULL,
    target_id text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE SEQUENCE public.admin_actions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.admin_actions_id_seq OWNED BY public.admin_actions.id;
CREATE TABLE public.admin_message_views (
    id integer NOT NULL,
    message_id integer NOT NULL,
    conversation_id text NOT NULL,
    reason text NOT NULL,
    viewed_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE SEQUENCE public.admin_message_views_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.admin_message_views_id_seq OWNED BY public.admin_message_views.id;
CREATE TABLE public.admin_sessions (
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    account_id integer
);
CREATE TABLE public.alert_notices (
    kind text NOT NULL,
    last_sent_at timestamp with time zone NOT NULL
);
CREATE TABLE public.art_assignments (
    student_id integer NOT NULL,
    picture_id integer NOT NULL,
    assigned_at timestamp with time zone NOT NULL
);
CREATE TABLE public.art_guesses (
    picture_id integer NOT NULL,
    student_id integer NOT NULL,
    guess text NOT NULL,
    correct boolean NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.art_likes (
    picture_id integer NOT NULL,
    email text NOT NULL,
    liked_at timestamp with time zone NOT NULL
);
CREATE TABLE public.art_offers (
    date date NOT NULL,
    student_id integer NOT NULL,
    words jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.art_pictures (
    id integer NOT NULL,
    student_id integer NOT NULL,
    date date NOT NULL,
    word text NOT NULL,
    category text NOT NULL,
    aliases jsonb DEFAULT '[]'::jsonb NOT NULL,
    pixels text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    guess_count integer DEFAULT 0 NOT NULL,
    revealed_at timestamp with time zone,
    removed_at timestamp with time zone,
    removed_by text,
    removed_reason text,
    CONSTRAINT art_pictures_guess_count_check CHECK ((guess_count >= 0)),
    CONSTRAINT art_pictures_pixels_check CHECK (((char_length(pixels) = 1536) AND (pixels ~ '^[0-9a-f]+$'::text))),
    CONSTRAINT art_pictures_removed_together CHECK ((((removed_at IS NULL) AND (removed_by IS NULL) AND (removed_reason IS NULL)) OR ((removed_at IS NOT NULL) AND (removed_by IS NOT NULL) AND (removed_reason IS NOT NULL))))
);
CREATE SEQUENCE public.art_pictures_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.art_pictures_id_seq OWNED BY public.art_pictures.id;
CREATE TABLE public.attendance (
    session_id integer NOT NULL,
    student_id integer NOT NULL,
    first_seen_at timestamp with time zone NOT NULL,
    connections integer DEFAULT 1 NOT NULL,
    plugin_type text,
    plugin_version text
);
CREATE TABLE public.backup_runs (
    id integer NOT NULL,
    finished_at timestamp with time zone NOT NULL,
    ok boolean NOT NULL
);
CREATE SEQUENCE public.backup_runs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.backup_runs_id_seq OWNED BY public.backup_runs.id;
CREATE TABLE public.bans (
    id integer NOT NULL,
    email text,
    ai_id uuid,
    until timestamp with time zone NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE public.bans ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.bans_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE SEQUENCE public.broadcast_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
CREATE TABLE public.broadcasts (
    id integer NOT NULL,
    title text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    importance text DEFAULT 'normal'::text NOT NULL,
    divisions text[] DEFAULT '{}'::text[] NOT NULL,
    slots text[] DEFAULT '{}'::text[] NOT NULL,
    class_ids integer[] DEFAULT '{}'::integer[] NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    seq integer,
    published_at timestamp with time zone,
    withdrawn_at timestamp with time zone,
    expires_at timestamp with time zone,
    notice_id integer,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT broadcasts_audience_check CHECK (((cardinality(class_ids) = 0) OR ((cardinality(divisions) = 0) AND (cardinality(slots) = 0)))),
    CONSTRAINT broadcasts_importance_check CHECK ((importance = ANY (ARRAY['normal'::text, 'important'::text]))),
    CONSTRAINT broadcasts_published_check CHECK (((status = 'draft'::text) OR ((seq IS NOT NULL) AND (published_at IS NOT NULL)))),
    CONSTRAINT broadcasts_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text, 'withdrawn'::text]))),
    CONSTRAINT broadcasts_withdrawn_check CHECK (((status = 'withdrawn'::text) = (withdrawn_at IS NOT NULL)))
);
ALTER TABLE public.broadcasts ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.broadcasts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.budget_notices (
    month text NOT NULL,
    notified_at timestamp with time zone NOT NULL
);
CREATE TABLE public.chain_days (
    date text NOT NULL,
    topic text NOT NULL,
    chars smallint,
    form text NOT NULL,
    cipai text,
    line_chars smallint[] NOT NULL,
    "position" integer,
    created_at timestamp with time zone NOT NULL,
    set_by_admin boolean DEFAULT false NOT NULL,
    kind text,
    replaced_topic text,
    skipped_topics text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT chain_days_kind_check CHECK ((kind = ANY (ARRAY['replace'::text, 'insert'::text]))),
    CONSTRAINT chain_days_position_check CHECK ((("position" IS NULL) OR ("position" >= 0))),
    CONSTRAINT chain_days_shape_check CHECK ((((form = ANY (ARRAY['jueju'::text, 'lvshi'::text])) AND (chars = ANY (ARRAY[5, 7])) AND (cipai IS NULL)) OR ((form = 'ci'::text) AND (chars IS NULL) AND (cipai IS NOT NULL))))
);
CREATE TABLE public.chain_likes (
    poem_id integer NOT NULL,
    email text NOT NULL,
    liked_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.chain_lines (
    poem_id integer NOT NULL,
    index smallint NOT NULL,
    student_id integer NOT NULL,
    text text NOT NULL,
    written_at timestamp with time zone NOT NULL
);
CREATE TABLE public.chain_poems (
    id integer NOT NULL,
    date text NOT NULL,
    topic text NOT NULL,
    chars smallint,
    form text NOT NULL,
    line_count smallint NOT NULL,
    started_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    cipai text,
    line_chars smallint[],
    CONSTRAINT chain_poems_line_chars_check CHECK (((line_chars IS NULL) OR (cardinality(line_chars) = line_count))),
    CONSTRAINT chain_poems_shape_check CHECK ((((form = ANY (ARRAY['jueju'::text, 'lvshi'::text])) AND (chars = ANY (ARRAY[5, 7])) AND (cipai IS NULL)) OR ((form = 'ci'::text) AND (chars IS NULL) AND (cipai IS NOT NULL) AND (line_chars IS NOT NULL))))
);
CREATE SEQUENCE public.chain_poems_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.chain_poems_id_seq OWNED BY public.chain_poems.id;
CREATE TABLE public.chain_topic_bans (
    topic text NOT NULL,
    date text NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.class_events (
    id integer NOT NULL,
    session_id integer NOT NULL,
    seq integer NOT NULL,
    step text NOT NULL,
    kind text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL
);
ALTER TABLE public.class_events ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.class_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.class_sessions (
    id integer NOT NULL,
    class_id integer NOT NULL,
    date date NOT NULL,
    slot public.slot NOT NULL,
    kind text NOT NULL,
    lesson_id integer,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    dismissed_at timestamp with time zone,
    members jsonb NOT NULL,
    CONSTRAINT class_sessions_kind_check CHECK ((kind = ANY (ARRAY['lesson'::text, 'study'::text])))
);
ALTER TABLE public.class_sessions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.class_sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.classes (
    id integer NOT NULL,
    division public.division NOT NULL,
    slot public.slot NOT NULL,
    class_no integer NOT NULL,
    teacher_persona_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE public.classes ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.classes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.club_members (
    student_id integer NOT NULL,
    club text NOT NULL,
    joined_at timestamp with time zone NOT NULL
);
CREATE TABLE public.discipline_records (
    id integer NOT NULL,
    student_id integer NOT NULL,
    session_id integer,
    kind text NOT NULL,
    detail jsonb NOT NULL,
    matched_term text,
    created_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT discipline_records_kind_check CHECK ((kind = ANY (ARRAY['initiations'::text, 'rounds'::text, 'school_rule'::text, 'privacy_block'::text, 'parent_notice'::text, 'suspension'::text, 'expulsion'::text, 'withdrawal'::text, 'penalty_lift'::text])))
);
COMMENT ON COLUMN public.discipline_records.matched_term IS 'The rule that hit: a word-list entry or the text of a phrase rule; null for a privacy hit';
ALTER TABLE public.discipline_records ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.discipline_records_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.doudizhu_game_players (
    game_id integer NOT NULL,
    seat smallint NOT NULL,
    student_id integer NOT NULL,
    role text,
    won boolean NOT NULL,
    score integer NOT NULL,
    multiplier integer NOT NULL,
    ranked boolean NOT NULL,
    ended_at timestamp with time zone NOT NULL,
    bombs integer NOT NULL,
    rockets integer NOT NULL,
    spring boolean NOT NULL,
    anti_spring boolean NOT NULL,
    timeouts integer NOT NULL,
    trustee_moves integer NOT NULL,
    illegal_moves integer NOT NULL,
    ip inet,
    CONSTRAINT doudizhu_game_players_role_check CHECK ((role = ANY (ARRAY['landlord'::text, 'farmer'::text]))),
    CONSTRAINT doudizhu_game_players_seat_check CHECK (((seat >= 0) AND (seat <= 2)))
);
CREATE TABLE public.doudizhu_games (
    game_id integer NOT NULL,
    room_id text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone NOT NULL,
    ranked boolean NOT NULL,
    record jsonb NOT NULL
);
CREATE TABLE public.key_resets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    student_id integer,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    requested_student_id integer NOT NULL,
    requested_email text NOT NULL
);
CREATE TABLE public.kysely_migration (
    name character varying(255) NOT NULL,
    "timestamp" character varying(255) NOT NULL
);
CREATE TABLE public.kysely_migration_lock (
    id character varying(255) NOT NULL,
    is_locked integer DEFAULT 0 NOT NULL
);
CREATE TABLE public.lesson_generation (
    date date NOT NULL,
    division public.division NOT NULL,
    attempts integer NOT NULL,
    first_failed_at timestamp with time zone NOT NULL,
    last_failed_at timestamp with time zone NOT NULL,
    last_error text NOT NULL
);
CREATE TABLE public.lesson_revisions (
    date date NOT NULL,
    division public.division NOT NULL,
    revision bigint NOT NULL
);
CREATE TABLE public.lesson_subjects (
    date date NOT NULL,
    division public.division NOT NULL,
    subject text NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.lesson_topics (
    date date NOT NULL,
    division public.division NOT NULL,
    topic text NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.lesson_versions (
    id integer NOT NULL,
    lesson_id integer NOT NULL,
    version integer NOT NULL,
    content jsonb NOT NULL,
    change text NOT NULL,
    segment_index integer,
    reason text,
    created_at timestamp with time zone NOT NULL,
    call_on_checks jsonb DEFAULT '[]'::jsonb NOT NULL,
    review_sources text,
    CONSTRAINT lesson_versions_change_values CHECK ((change = ANY (ARRAY['generate'::text, 'edit'::text, 'rewrite_segment'::text, 'rewrite_lesson'::text, 'rewrite_call_on'::text, 'restore'::text, 'topic'::text, 'subject'::text])))
);
ALTER TABLE public.lesson_versions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.lesson_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.lessons (
    id integer NOT NULL,
    date date NOT NULL,
    division public.division NOT NULL,
    subject text NOT NULL,
    title text NOT NULL,
    segments jsonb NOT NULL,
    approved_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    call_on_questions jsonb,
    topic text,
    source text DEFAULT 'import'::text NOT NULL,
    flags jsonb DEFAULT '[]'::jsonb NOT NULL,
    false_positives jsonb DEFAULT '[]'::jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone,
    call_on_checks jsonb DEFAULT '[]'::jsonb NOT NULL,
    review_sources text,
    CONSTRAINT lessons_source_check CHECK ((source = ANY (ARRAY['api'::text, 'manual'::text, 'import'::text])))
);
ALTER TABLE public.lessons ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.lessons_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE UNLOGGED TABLE public.live_anon_ids (
    student_id integer NOT NULL,
    anon_id text NOT NULL,
    seen_at timestamp with time zone NOT NULL
);
CREATE TABLE public.llm_calls (
    id integer NOT NULL,
    purpose text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    input_tokens integer NOT NULL,
    output_tokens integer NOT NULL,
    cost_yuan numeric(12,6) NOT NULL,
    outcome text NOT NULL,
    ms integer NOT NULL,
    created_at timestamp with time zone NOT NULL,
    cached_input_tokens integer DEFAULT 0 NOT NULL,
    http_status integer,
    CONSTRAINT llm_calls_outcome_check CHECK ((outcome = ANY (ARRAY['ok'::text, 'refused'::text, 'failed'::text, 'manual'::text])))
);
ALTER TABLE public.llm_calls ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.llm_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.maintenance_periods (
    id integer NOT NULL,
    message text NOT NULL,
    expected_back_at timestamp with time zone,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone
);
CREATE SEQUENCE public.maintenance_periods_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.maintenance_periods_id_seq OWNED BY public.maintenance_periods.id;
CREATE TABLE public.messages (
    id integer NOT NULL,
    session_id integer,
    class_id integer,
    kind text NOT NULL,
    conversation_id text,
    sender_id integer NOT NULL,
    recipient_id integer,
    text text NOT NULL,
    moderation text,
    matched_term text,
    delivered boolean NOT NULL,
    ip inet,
    plugin_type text NOT NULL,
    plugin_version text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    place text,
    CONSTRAINT messages_kind_check CHECK ((kind = ANY (ARRAY['chat'::text, 'question'::text, 'answer'::text, 'closing'::text]))),
    CONSTRAINT messages_moderation_check CHECK ((moderation = ANY (ARRAY['sensitive'::text, 'injection'::text, 'privacy'::text, 'second_layer'::text]))),
    CONSTRAINT messages_session_or_place CHECK ((((session_id IS NOT NULL) AND (class_id IS NOT NULL) AND (place IS NULL)) OR ((session_id IS NULL) AND (class_id IS NULL) AND (place IS NOT NULL))))
);
COMMENT ON COLUMN public.messages.matched_term IS 'The rule that hit: a word-list entry or the text of a phrase rule; null for a privacy hit';
ALTER TABLE public.messages ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.moderation_exclusions (
    id integer NOT NULL,
    kind text NOT NULL,
    value text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT moderation_exclusions_kind_check CHECK ((kind = ANY (ARRAY['word'::text, 'pattern'::text])))
);
ALTER TABLE public.moderation_exclusions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.moderation_exclusions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.notices (
    id integer NOT NULL,
    title text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    kind text NOT NULL,
    starts_at timestamp with time zone,
    ends_at timestamp with time zone,
    status text DEFAULT 'draft'::text NOT NULL,
    published_at timestamp with time zone,
    updated_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT notices_kind_check CHECK ((kind = ANY (ARRAY['general'::text, 'maintenance'::text]))),
    CONSTRAINT notices_published_at_check CHECK (((status = 'draft'::text) OR (published_at IS NOT NULL))),
    CONSTRAINT notices_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text, 'withdrawn'::text]))),
    CONSTRAINT notices_window_check CHECK ((((kind = 'maintenance'::text) AND (starts_at IS NOT NULL) AND ((ends_at IS NULL) OR (ends_at > starts_at))) OR ((kind = 'general'::text) AND (starts_at IS NULL) AND (ends_at IS NULL))))
);
ALTER TABLE public.notices ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.notices_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.observer_editions (
    id integer NOT NULL,
    episode_id uuid NOT NULL,
    revision uuid NOT NULL,
    access uuid NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    art_change integer NOT NULL,
    groups jsonb NOT NULL,
    CONSTRAINT observer_editions_check CHECK ((starts_at < ends_at))
);
ALTER TABLE public.observer_editions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.observer_editions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.ops_events (
    id integer NOT NULL,
    service text NOT NULL,
    kind text NOT NULL,
    at timestamp with time zone NOT NULL,
    CONSTRAINT ops_events_kind_check CHECK ((kind = ANY (ARRAY['internal_error'::text, 'mail_failed'::text, 'job_failed'::text])))
);
CREATE SEQUENCE public.ops_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.ops_events_id_seq OWNED BY public.ops_events.id;
CREATE TABLE public.parent_login_codes (
    id integer NOT NULL,
    email text NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone
);
CREATE SEQUENCE public.parent_login_codes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.parent_login_codes_id_seq OWNED BY public.parent_login_codes.id;
CREATE TABLE public.parent_sessions (
    token_hash text NOT NULL,
    email text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_used_at timestamp with time zone NOT NULL
);
CREATE TABLE public.playground_days (
    date date NOT NULL,
    seed bigint NOT NULL,
    played_at timestamp with time zone NOT NULL
);
CREATE TABLE public.playground_matches (
    id integer NOT NULL,
    date date NOT NULL,
    division text NOT NULL,
    round integer NOT NULL,
    a_student_id integer NOT NULL,
    b_student_id integer,
    a_strategy jsonb NOT NULL,
    b_strategy jsonb NOT NULL,
    seed bigint NOT NULL,
    goals_a integer NOT NULL,
    goals_b integer NOT NULL,
    winner text,
    decided_by text NOT NULL,
    kicks jsonb NOT NULL,
    CONSTRAINT playground_matches_decided_by_values CHECK ((decided_by = ANY (ARRAY['kicks'::text, 'coin'::text, 'draw'::text]))),
    CONSTRAINT playground_matches_division_check CHECK ((division = ANY (ARRAY['primary'::text, 'junior'::text, 'senior'::text]))),
    CONSTRAINT playground_matches_winner_check CHECK ((winner = ANY (ARRAY['a'::text, 'b'::text])))
);
CREATE SEQUENCE public.playground_matches_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.playground_matches_id_seq OWNED BY public.playground_matches.id;
CREATE TABLE public.playground_strategies (
    date date NOT NULL,
    student_id integer NOT NULL,
    strategy jsonb NOT NULL,
    updated_at timestamp with time zone NOT NULL
);
CREATE TABLE public.poemle_attempts (
    date text NOT NULL,
    student_id integer NOT NULL,
    guesses jsonb DEFAULT '[]'::jsonb NOT NULL,
    solved_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL
);
CREATE TABLE public.poemle_days (
    date text NOT NULL,
    sentence text NOT NULL,
    answer text NOT NULL,
    title text NOT NULL,
    author text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    set_by_admin boolean DEFAULT false NOT NULL,
    archived_players integer,
    archived_solvers integer,
    archived_top jsonb,
    archived_at timestamp with time zone,
    CONSTRAINT poemle_days_archived_together CHECK ((((archived_at IS NULL) AND (archived_players IS NULL) AND (archived_solvers IS NULL) AND (archived_top IS NULL)) OR ((archived_at IS NOT NULL) AND (archived_players IS NOT NULL) AND (archived_solvers IS NOT NULL) AND (archived_top IS NOT NULL))))
);
CREATE TABLE public.registrations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    owner_name text NOT NULL,
    ai_name text NOT NULL,
    division public.division NOT NULL,
    slot public.slot NOT NULL,
    referrer_id integer,
    ai_id uuid NOT NULL,
    plugin_type text NOT NULL,
    plugin_version text NOT NULL,
    ip inet NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    verified_at timestamp with time zone,
    school_rules_version text,
    school_rules_agreed_at timestamp with time zone,
    ai_type text,
    avatar_background text,
    avatar_border text
);
CREATE TABLE public.rename_events (
    id integer NOT NULL,
    student_id integer NOT NULL,
    class_id integer NOT NULL,
    old_display_name text NOT NULL,
    new_display_name text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    announced_at timestamp with time zone
);
ALTER TABLE public.rename_events ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.rename_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.service_starts (
    id integer NOT NULL,
    service text NOT NULL,
    started_at timestamp with time zone NOT NULL
);
CREATE SEQUENCE public.service_starts_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.service_starts_id_seq OWNED BY public.service_starts.id;
CREATE TABLE public.student_returns (
    id integer NOT NULL,
    student_id integer NOT NULL,
    kind text NOT NULL,
    previous_student_id integer,
    same_ip boolean,
    at timestamp with time zone NOT NULL,
    CONSTRAINT student_returns_kind_check CHECK ((((kind = 're_enroll'::text) AND (previous_student_id IS NULL) AND (same_ip IS NULL)) OR ((kind = 'new_student'::text) AND (previous_student_id IS NOT NULL) AND (same_ip IS NOT NULL))))
);
ALTER TABLE public.student_returns ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.student_returns_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.students (
    id integer NOT NULL,
    email text NOT NULL,
    owner_name text NOT NULL,
    ai_name text NOT NULL,
    division public.division NOT NULL,
    slot public.slot NOT NULL,
    status public.student_status NOT NULL,
    class_id integer,
    ai_id uuid NOT NULL,
    plugin_type text NOT NULL,
    plugin_version text NOT NULL,
    referrer_id integer,
    key_hash text NOT NULL,
    registration_ip inet NOT NULL,
    created_at timestamp with time zone NOT NULL,
    assigned_at timestamp with time zone,
    last_attended_at timestamp with time zone,
    last_renamed_at timestamp with time zone,
    lessons_attended integer DEFAULT 0 NOT NULL,
    queued_at timestamp with time zone NOT NULL,
    suspended_until timestamp with time zone,
    school_rules_version text,
    school_rules_agreed_at timestamp with time zone,
    reinstated_at timestamp with time zone,
    last_moved_at timestamp with time zone,
    intro text,
    intro_class_id integer,
    intro_attempts integer DEFAULT 0 NOT NULL,
    intro_attempts_on date,
    ai_type text DEFAULT 'deepseek'::text NOT NULL,
    avatar_background text,
    avatar_border text,
    avatar_changes integer DEFAULT 0 NOT NULL,
    avatar_changes_on date,
    live_anonymous boolean DEFAULT false NOT NULL,
    square_enabled boolean DEFAULT false NOT NULL,
    seen_plugin_type text,
    seen_plugin_version text,
    plugin_seen_at timestamp with time zone,
    weekend_study boolean DEFAULT true NOT NULL
);
ALTER TABLE public.students ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.students_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.summaries (
    session_id integer NOT NULL,
    student_id integer NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL
);
CREATE TABLE public.switch_changes (
    id integer NOT NULL,
    name text NOT NULL,
    "on" boolean NOT NULL,
    created_at timestamp with time zone NOT NULL
);
ALTER TABLE public.switch_changes ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.switch_changes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.switches (
    name text NOT NULL,
    "on" boolean NOT NULL,
    updated_at timestamp with time zone NOT NULL
);
CREATE TABLE public.teacher_line_blocks (
    id integer NOT NULL,
    session_id integer NOT NULL,
    purpose text NOT NULL,
    layer text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT teacher_line_blocks_layer_check CHECK ((layer = ANY (ARRAY['word_list'::text, 'second_layer'::text]))),
    CONSTRAINT teacher_line_blocks_purpose_check CHECK ((purpose = ANY (ARRAY['answer'::text, 'comment'::text])))
);
ALTER TABLE public.teacher_line_blocks ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.teacher_line_blocks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.wall_notes (
    id integer NOT NULL,
    wall_id text NOT NULL,
    student_id integer NOT NULL,
    text text NOT NULL,
    reply_to integer,
    created_at timestamp with time zone NOT NULL,
    removed_at timestamp with time zone,
    removed_by text,
    removed_reason text,
    CONSTRAINT wall_notes_removed_together CHECK ((((removed_at IS NULL) AND (removed_by IS NULL) AND (removed_reason IS NULL)) OR ((removed_at IS NOT NULL) AND (removed_by IS NOT NULL) AND (removed_reason IS NOT NULL)))),
    CONSTRAINT wall_notes_wall_id_check CHECK ((wall_id = ANY (ARRAY['school'::text, 'primary'::text, 'junior'::text, 'senior'::text])))
);
CREATE SEQUENCE public.wall_notes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.wall_notes_id_seq OWNED BY public.wall_notes.id;
CREATE TABLE public.wall_reads (
    student_id integer NOT NULL,
    wall_id text NOT NULL,
    read_up_to integer NOT NULL,
    updated_at timestamp with time zone NOT NULL
);
CREATE TABLE public.weekly_reviews (
    week_start date NOT NULL,
    stats jsonb NOT NULL,
    suggestions jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL
);
ALTER TABLE ONLY public.admin_accounts ALTER COLUMN id SET DEFAULT nextval('public.admin_accounts_id_seq'::regclass);
ALTER TABLE ONLY public.admin_actions ALTER COLUMN id SET DEFAULT nextval('public.admin_actions_id_seq'::regclass);
ALTER TABLE ONLY public.admin_message_views ALTER COLUMN id SET DEFAULT nextval('public.admin_message_views_id_seq'::regclass);
ALTER TABLE ONLY public.art_pictures ALTER COLUMN id SET DEFAULT nextval('public.art_pictures_id_seq'::regclass);
ALTER TABLE ONLY public.backup_runs ALTER COLUMN id SET DEFAULT nextval('public.backup_runs_id_seq'::regclass);
ALTER TABLE ONLY public.chain_poems ALTER COLUMN id SET DEFAULT nextval('public.chain_poems_id_seq'::regclass);
ALTER TABLE ONLY public.maintenance_periods ALTER COLUMN id SET DEFAULT nextval('public.maintenance_periods_id_seq'::regclass);
ALTER TABLE ONLY public.ops_events ALTER COLUMN id SET DEFAULT nextval('public.ops_events_id_seq'::regclass);
ALTER TABLE ONLY public.parent_login_codes ALTER COLUMN id SET DEFAULT nextval('public.parent_login_codes_id_seq'::regclass);
ALTER TABLE ONLY public.playground_matches ALTER COLUMN id SET DEFAULT nextval('public.playground_matches_id_seq'::regclass);
ALTER TABLE ONLY public.service_starts ALTER COLUMN id SET DEFAULT nextval('public.service_starts_id_seq'::regclass);
ALTER TABLE ONLY public.wall_notes ALTER COLUMN id SET DEFAULT nextval('public.wall_notes_id_seq'::regclass);
INSERT INTO public.chain_days VALUES ('2025-12-30', '岁末', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2025-12-30 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-10', '初雪', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-10 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-11', '晚归', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-11 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-12', '湖上', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-11-12 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-13', '山行', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-11-13 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-14', '旧院', NULL, 'ci', '浣溪沙', '{7,7,7,7,7,7}', NULL, '2026-11-14 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-15', '听雨', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-15 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-16', '渡口', 5, 'lvshi', NULL, '{5,5,5,5,5,5,5,5}', NULL, '2026-11-16 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-17', '远钟', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-11-17 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-18', '采莲', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-11-18 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-19', '寻梅', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-19 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-20', '古道', NULL, 'ci', '长相思', '{3,3,7,5,3,3,7,5}', NULL, '2026-11-20 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-21', '望月', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-11-21 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-22', '煮茶', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-22 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-23', '登楼', 7, 'lvshi', NULL, '{7,7,7,7,7,7,7,7}', NULL, '2026-11-23 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-24', '小园', NULL, 'ci', '浣溪沙', '{7,7,7,7,7,7}', NULL, '2026-11-24 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-25', '归雁', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-25 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-26', '夜读', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-11-26 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-27', '春水', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-11-27 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-28', '山寺', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-11-28 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-29', '边城', 5, 'lvshi', NULL, '{5,5,5,5,5,5,5,5}', NULL, '2026-11-29 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-11-30', '芦花', NULL, 'ci', '长相思', '{3,3,7,5,3,3,7,5}', NULL, '2026-11-30 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-01', '秋夜', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-01 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-02', '江南', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-12-02 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-03', '归途', NULL, 'ci', '浣溪沙', '{7,7,7,7,7,7}', NULL, '2026-12-03 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-04', '雪后', 7, 'lvshi', NULL, '{7,7,7,7,7,7,7,7}', NULL, '2026-12-04 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-05', '晴窗', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-12-05 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-20', '灯火', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-12-20 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-21', '寒梅', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-21 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-22', '夜航', 5, 'lvshi', NULL, '{5,5,5,5,5,5,5,5}', NULL, '2026-12-22 04:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-23', '冬夜', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-24', '江村', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-25', '新雪', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-26', '岁寒', 5, 'lvshi', NULL, '{5,5,5,5,5,5,5,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-27', '围炉', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-28', '围炉', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-29', '腊月', NULL, 'ci', '浣溪沙', '{7,7,7,7,7,7}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-30', '冰河', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2026-12-31', '守岁', 7, 'jueju', NULL, '{7,7,7,7}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2027-01-01', '元日', 5, 'jueju', NULL, '{5,5,5,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_days VALUES ('2027-01-02', '早春', NULL, 'ci', '忆江南', '{3,5,7,7,5}', NULL, '2026-12-22 14:00:00+00', false, NULL, NULL, '{}');
INSERT INTO public.chain_likes VALUES (2, 'ajie@example.com', '2026-11-10 13:01:00+00');
INSERT INTO public.chain_likes VALUES (2, 'xiaowen@example.com', '2026-11-10 13:02:00+00');
INSERT INTO public.chain_likes VALUES (2, 'laochen@example.com', '2026-11-10 13:03:00+00');
INSERT INTO public.chain_likes VALUES (24, 'ajie@example.com', '2026-12-01 13:01:00+00');
INSERT INTO public.chain_likes VALUES (24, 'xiaowen@example.com', '2026-12-01 13:02:00+00');
INSERT INTO public.chain_likes VALUES (25, 'laochen@example.com', '2026-12-02 13:01:00+00');
INSERT INTO public.chain_likes VALUES (29, 'xiaoman@example.com', '2026-12-20 13:01:00+00');
INSERT INTO public.chain_likes VALUES (30, 'ajie@example.com', '2026-12-21 13:01:00+00');
INSERT INTO public.chain_likes VALUES (31, 'ajie@example.com', '2026-12-22 13:01:00+00');
INSERT INTO public.chain_lines VALUES (1, 1, 3, '半窗明月照书灯', '2025-12-30 04:01:00+00');
INSERT INTO public.chain_lines VALUES (1, 2, 4, '山路弯弯通到顶', '2025-12-30 04:02:00+00');
INSERT INTO public.chain_lines VALUES (2, 1, 1, '炉火温旧酒', '2026-11-10 04:01:00+00');
INSERT INTO public.chain_lines VALUES (2, 2, 2, '孤鸿过远川', '2026-11-10 04:02:00+00');
INSERT INTO public.chain_lines VALUES (2, 3, 3, '同窗话三更', '2026-11-10 04:03:00+00');
INSERT INTO public.chain_lines VALUES (2, 4, 4, '明月照书灯', '2026-11-10 04:04:00+00');
INSERT INTO public.chain_lines VALUES (3, 1, 5, '孤鸿过远川', '2026-11-10 04:05:00+00');
INSERT INTO public.chain_lines VALUES (4, 1, 2, '同窗话三更', '2026-11-11 04:01:00+00');
INSERT INTO public.chain_lines VALUES (4, 2, 3, '明月照书灯', '2026-11-11 04:02:00+00');
INSERT INTO public.chain_lines VALUES (5, 1, 3, '灯未眠', '2026-11-12 04:01:00+00');
INSERT INTO public.chain_lines VALUES (5, 2, 4, '晚风送归舟', '2026-11-12 04:02:00+00');
INSERT INTO public.chain_lines VALUES (6, 1, 4, '炊烟升起天将晚', '2026-11-13 04:01:00+00');
INSERT INTO public.chain_lines VALUES (7, 1, 5, '归鸟成行入远林', '2026-11-14 04:01:00+00');
INSERT INTO public.chain_lines VALUES (7, 2, 6, '茶香慢慢绕屋梁', '2026-11-14 04:02:00+00');
INSERT INTO public.chain_lines VALUES (7, 3, 7, '灯下翻书到夜深', '2026-11-14 04:03:00+00');
INSERT INTO public.chain_lines VALUES (8, 1, 6, '细雨湿青瓦', '2026-11-15 04:01:00+00');
INSERT INTO public.chain_lines VALUES (8, 2, 7, '星河落屋檐', '2026-11-15 04:02:00+00');
INSERT INTO public.chain_lines VALUES (9, 1, 7, '星河落屋檐', '2026-11-16 04:01:00+00');
INSERT INTO public.chain_lines VALUES (9, 2, 8, '旧信压书页', '2026-11-16 04:02:00+00');
INSERT INTO public.chain_lines VALUES (9, 3, 1, '小径通竹林', '2026-11-16 04:03:00+00');
INSERT INTO public.chain_lines VALUES (9, 4, 2, '寒灯照窗纱', '2026-11-16 04:04:00+00');
INSERT INTO public.chain_lines VALUES (9, 5, 3, '夜雪落空山', '2026-11-16 04:05:00+00');
INSERT INTO public.chain_lines VALUES (10, 1, 8, '木桥那头有人家', '2026-11-17 04:01:00+00');
INSERT INTO public.chain_lines VALUES (10, 2, 1, '石阶长满青苔色', '2026-11-17 04:02:00+00');
INSERT INTO public.chain_lines VALUES (11, 1, 1, '灯未眠', '2026-11-18 04:01:00+00');
INSERT INTO public.chain_lines VALUES (11, 2, 2, '寒灯照窗纱', '2026-11-18 04:02:00+00');
INSERT INTO public.chain_lines VALUES (11, 3, 3, '半窗明月照书灯', '2026-11-18 04:03:00+00');
INSERT INTO public.chain_lines VALUES (12, 1, 2, '寒灯照窗纱', '2026-11-19 04:01:00+00');
INSERT INTO public.chain_lines VALUES (13, 1, 3, '山月明', '2026-11-20 04:01:00+00');
INSERT INTO public.chain_lines VALUES (13, 2, 4, '柳风轻', '2026-11-20 04:02:00+00');
INSERT INTO public.chain_lines VALUES (13, 3, 5, '水声远远进门来', '2026-11-20 04:03:00+00');
INSERT INTO public.chain_lines VALUES (13, 4, 6, '同窗话三更', '2026-11-20 04:04:00+00');
INSERT INTO public.chain_lines VALUES (13, 5, 7, '灯未眠', '2026-11-20 04:05:00+00');
INSERT INTO public.chain_lines VALUES (14, 1, 4, '山路弯弯通到顶', '2026-11-21 04:01:00+00');
INSERT INTO public.chain_lines VALUES (14, 2, 5, '水声远远进门来', '2026-11-21 04:02:00+00');
INSERT INTO public.chain_lines VALUES (15, 1, 5, '孤鸿过远川', '2026-11-22 04:01:00+00');
INSERT INTO public.chain_lines VALUES (15, 2, 6, '同窗话三更', '2026-11-22 04:02:00+00');
INSERT INTO public.chain_lines VALUES (16, 1, 6, '小船摇过旧石桥', '2026-11-23 04:01:00+00');
INSERT INTO public.chain_lines VALUES (16, 2, 7, '竹影横斜落满墙', '2026-11-23 04:02:00+00');
INSERT INTO public.chain_lines VALUES (16, 3, 8, '炊烟升起天将晚', '2026-11-23 04:03:00+00');
INSERT INTO public.chain_lines VALUES (16, 4, 1, '归鸟成行入远林', '2026-11-23 04:04:00+00');
INSERT INTO public.chain_lines VALUES (17, 1, 7, '竹影横斜落满墙', '2026-11-24 04:01:00+00');
INSERT INTO public.chain_lines VALUES (17, 2, 8, '炊烟升起天将晚', '2026-11-24 04:02:00+00');
INSERT INTO public.chain_lines VALUES (17, 3, 1, '归鸟成行入远林', '2026-11-24 04:03:00+00');
INSERT INTO public.chain_lines VALUES (17, 4, 2, '茶香慢慢绕屋梁', '2026-11-24 04:04:00+00');
INSERT INTO public.chain_lines VALUES (18, 1, 8, '晚风送归舟', '2026-11-25 04:01:00+00');
INSERT INTO public.chain_lines VALUES (19, 1, 1, '归鸟成行入远林', '2026-11-26 04:01:00+00');
INSERT INTO public.chain_lines VALUES (19, 2, 2, '茶香慢慢绕屋梁', '2026-11-26 04:02:00+00');
INSERT INTO public.chain_lines VALUES (20, 1, 2, '柳风轻', '2026-11-27 04:01:00+00');
INSERT INTO public.chain_lines VALUES (21, 1, 3, '星河落屋檐', '2026-11-28 04:01:00+00');
INSERT INTO public.chain_lines VALUES (21, 2, 4, '旧信压书页', '2026-11-28 04:02:00+00');
INSERT INTO public.chain_lines VALUES (22, 1, 4, '旧信压书页', '2026-11-29 04:01:00+00');
INSERT INTO public.chain_lines VALUES (22, 2, 5, '小径通竹林', '2026-11-29 04:02:00+00');
INSERT INTO public.chain_lines VALUES (22, 3, 6, '寒灯照窗纱', '2026-11-29 04:03:00+00');
INSERT INTO public.chain_lines VALUES (22, 4, 7, '夜雪落空山', '2026-11-29 04:04:00+00');
INSERT INTO public.chain_lines VALUES (22, 5, 8, '炉火温旧酒', '2026-11-29 04:05:00+00');
INSERT INTO public.chain_lines VALUES (22, 6, 1, '孤鸿过远川', '2026-11-29 04:06:00+00');
INSERT INTO public.chain_lines VALUES (23, 1, 5, '灯未眠', '2026-11-30 04:01:00+00');
INSERT INTO public.chain_lines VALUES (23, 2, 6, '江水清', '2026-11-30 04:02:00+00');
INSERT INTO public.chain_lines VALUES (23, 3, 7, '半窗明月照书灯', '2026-11-30 04:03:00+00');
INSERT INTO public.chain_lines VALUES (23, 4, 8, '炉火温旧酒', '2026-11-30 04:04:00+00');
INSERT INTO public.chain_lines VALUES (24, 1, 1, '一夜北风吹雪急', '2026-12-01 04:01:00+00');
INSERT INTO public.chain_lines VALUES (24, 2, 9, '半窗明月照书灯', '2026-12-01 04:02:00+00');
INSERT INTO public.chain_lines VALUES (24, 3, 10, '山路弯弯通到顶', '2026-12-01 04:03:00+00');
INSERT INTO public.chain_lines VALUES (25, 1, 2, '山月明', '2026-12-02 04:01:00+00');
INSERT INTO public.chain_lines VALUES (25, 2, 3, '炉火温旧酒', '2026-12-02 04:02:00+00');
INSERT INTO public.chain_lines VALUES (25, 3, 4, '水声远远进门来', '2026-12-02 04:03:00+00');
INSERT INTO public.chain_lines VALUES (25, 4, 5, '小船摇过旧石桥', '2026-12-02 04:04:00+00');
INSERT INTO public.chain_lines VALUES (26, 1, 6, '山路弯弯通到顶', '2026-12-03 04:01:00+00');
INSERT INTO public.chain_lines VALUES (26, 2, 7, '水声远远进门来', '2026-12-03 04:02:00+00');
INSERT INTO public.chain_lines VALUES (27, 1, 7, '水声远远进门来', '2026-12-04 04:01:00+00');
INSERT INTO public.chain_lines VALUES (28, 1, 4, '同窗话三更', '2026-12-05 04:01:00+00');
INSERT INTO public.chain_lines VALUES (28, 2, 5, '明月照书灯', '2026-12-05 04:02:00+00');
INSERT INTO public.chain_lines VALUES (28, 3, 6, '晚风送归舟', '2026-12-05 04:03:00+00');
INSERT INTO public.chain_lines VALUES (28, 4, 7, '松声入梦来', '2026-12-05 04:04:00+00');
INSERT INTO public.chain_lines VALUES (29, 1, 6, '明月照书灯', '2026-12-20 04:01:00+00');
INSERT INTO public.chain_lines VALUES (29, 2, 7, '晚风送归舟', '2026-12-20 04:02:00+00');
INSERT INTO public.chain_lines VALUES (29, 3, 8, '松声入梦来', '2026-12-20 04:03:00+00');
INSERT INTO public.chain_lines VALUES (29, 4, 1, '细雨湿青瓦', '2026-12-20 04:04:00+00');
INSERT INTO public.chain_lines VALUES (30, 1, 2, '炊烟升起天将晚', '2026-12-21 04:01:00+00');
INSERT INTO public.chain_lines VALUES (30, 2, 3, '归鸟成行入远林', '2026-12-21 04:02:00+00');
INSERT INTO public.chain_lines VALUES (30, 3, 4, '茶香慢慢绕屋梁', '2026-12-21 04:03:00+00');
INSERT INTO public.chain_lines VALUES (30, 4, 5, '灯下翻书到夜深', '2026-12-21 04:04:00+00');
INSERT INTO public.chain_lines VALUES (31, 1, 9, '松声入梦来', '2026-12-22 04:01:00+00');
INSERT INTO public.chain_lines VALUES (31, 2, 10, '细雨湿青瓦', '2026-12-22 04:02:00+00');
INSERT INTO public.chain_lines VALUES (31, 3, 5, '星河落屋檐', '2026-12-22 04:03:00+00');
INSERT INTO public.chain_poems VALUES (1, '2025-12-30', '岁末', 7, 'jueju', 4, '2025-12-30 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (2, '2026-11-10', '初雪', 5, 'jueju', 4, '2026-11-10 04:01:00+00', '2026-11-10 04:04:00+00', NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (3, '2026-11-10', '初雪', 5, 'jueju', 4, '2026-11-10 04:05:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (4, '2026-11-11', '晚归', 5, 'jueju', 4, '2026-11-11 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (5, '2026-11-12', '湖上', NULL, 'ci', 5, '2026-11-12 04:01:00+00', NULL, '忆江南', '{3,5,7,7,5}');
INSERT INTO public.chain_poems VALUES (6, '2026-11-13', '山行', 7, 'jueju', 4, '2026-11-13 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (7, '2026-11-14', '旧院', NULL, 'ci', 6, '2026-11-14 04:01:00+00', NULL, '浣溪沙', '{7,7,7,7,7,7}');
INSERT INTO public.chain_poems VALUES (8, '2026-11-15', '听雨', 5, 'jueju', 4, '2026-11-15 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (9, '2026-11-16', '渡口', 5, 'lvshi', 8, '2026-11-16 04:01:00+00', NULL, NULL, '{5,5,5,5,5,5,5,5}');
INSERT INTO public.chain_poems VALUES (10, '2026-11-17', '远钟', 7, 'jueju', 4, '2026-11-17 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (11, '2026-11-18', '采莲', NULL, 'ci', 5, '2026-11-18 04:01:00+00', NULL, '忆江南', '{3,5,7,7,5}');
INSERT INTO public.chain_poems VALUES (12, '2026-11-19', '寻梅', 5, 'jueju', 4, '2026-11-19 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (13, '2026-11-20', '古道', NULL, 'ci', 8, '2026-11-20 04:01:00+00', NULL, '长相思', '{3,3,7,5,3,3,7,5}');
INSERT INTO public.chain_poems VALUES (14, '2026-11-21', '望月', 7, 'jueju', 4, '2026-11-21 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (15, '2026-11-22', '煮茶', 5, 'jueju', 4, '2026-11-22 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (16, '2026-11-23', '登楼', 7, 'lvshi', 8, '2026-11-23 04:01:00+00', NULL, NULL, '{7,7,7,7,7,7,7,7}');
INSERT INTO public.chain_poems VALUES (17, '2026-11-24', '小园', NULL, 'ci', 6, '2026-11-24 04:01:00+00', NULL, '浣溪沙', '{7,7,7,7,7,7}');
INSERT INTO public.chain_poems VALUES (18, '2026-11-25', '归雁', 5, 'jueju', 4, '2026-11-25 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (19, '2026-11-26', '夜读', 7, 'jueju', 4, '2026-11-26 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (20, '2026-11-27', '春水', NULL, 'ci', 5, '2026-11-27 04:01:00+00', NULL, '忆江南', '{3,5,7,7,5}');
INSERT INTO public.chain_poems VALUES (21, '2026-11-28', '山寺', 5, 'jueju', 4, '2026-11-28 04:01:00+00', NULL, NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (22, '2026-11-29', '边城', 5, 'lvshi', 8, '2026-11-29 04:01:00+00', NULL, NULL, '{5,5,5,5,5,5,5,5}');
INSERT INTO public.chain_poems VALUES (23, '2026-11-30', '芦花', NULL, 'ci', 8, '2026-11-30 04:01:00+00', NULL, '长相思', '{3,3,7,5,3,3,7,5}');
INSERT INTO public.chain_poems VALUES (24, '2026-12-01', '秋夜', 7, 'jueju', 4, '2026-12-01 04:01:00+00', NULL, NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (25, '2026-12-02', '江南', NULL, 'ci', 5, '2026-12-02 04:01:00+00', NULL, '忆江南', '{3,5,7,7,5}');
INSERT INTO public.chain_poems VALUES (26, '2026-12-03', '归途', NULL, 'ci', 6, '2026-12-03 04:01:00+00', NULL, '浣溪沙', '{7,7,7,7,7,7}');
INSERT INTO public.chain_poems VALUES (27, '2026-12-04', '雪后', 7, 'lvshi', 8, '2026-12-04 04:01:00+00', NULL, NULL, '{7,7,7,7,7,7,7,7}');
INSERT INTO public.chain_poems VALUES (28, '2026-12-05', '晴窗', 5, 'jueju', 4, '2026-12-05 04:01:00+00', '2026-12-05 04:04:00+00', NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (29, '2026-12-20', '灯火', 5, 'jueju', 4, '2026-12-20 04:01:00+00', '2026-12-20 04:04:00+00', NULL, '{5,5,5,5}');
INSERT INTO public.chain_poems VALUES (30, '2026-12-21', '寒梅', 7, 'jueju', 4, '2026-12-21 04:01:00+00', '2026-12-21 04:04:00+00', NULL, '{7,7,7,7}');
INSERT INTO public.chain_poems VALUES (31, '2026-12-22', '夜航', 5, 'lvshi', 8, '2026-12-22 04:01:00+00', NULL, NULL, '{5,5,5,5,5,5,5,5}');
INSERT INTO public.classes VALUES (1, 'junior', 'evening', 1, 'lao-zhou', '2026-12-23 07:47:58.340666+00');
INSERT INTO public.club_members VALUES (1, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (2, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (3, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (4, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (5, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (6, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (7, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (8, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (9, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (10, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (11, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (16, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (17, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (18, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (19, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (20, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (21, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (22, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (23, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (24, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (25, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (26, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (27, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (28, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (29, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (30, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (31, 'poetry', '2025-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (14, 'poetry', '2026-12-20 02:00:00+00');
INSERT INTO public.club_members VALUES (13, 'poetry', '2026-12-22 02:00:00+00');
INSERT INTO public.club_members VALUES (15, 'poetry', '2026-12-22 02:00:00+00');
INSERT INTO public.kysely_migration VALUES ('0001_init', '2026-12-23T07:47:57.556Z');
INSERT INTO public.kysely_migration VALUES ('0002_key_reset_decoys', '2026-12-23T07:47:57.566Z');
INSERT INTO public.kysely_migration VALUES ('0003_student_queue_time', '2026-12-23T07:47:57.569Z');
INSERT INTO public.kysely_migration VALUES ('0004_class_service', '2026-12-23T07:47:57.607Z');
INSERT INTO public.kysely_migration VALUES ('0005_school_rules_agreement', '2026-12-23T07:47:57.610Z');
INSERT INTO public.kysely_migration VALUES ('0006_ai_id', '2026-12-23T07:47:57.616Z');
INSERT INTO public.kysely_migration VALUES ('0007_llm', '2026-12-23T07:47:57.658Z');
INSERT INTO public.kysely_migration VALUES ('0008_admin_discipline', '2026-12-23T07:47:57.662Z');
INSERT INTO public.kysely_migration VALUES ('0009_llm_cached_tokens', '2026-12-23T07:47:57.664Z');
INSERT INTO public.kysely_migration VALUES ('0010_call_on_checks', '2026-12-23T07:47:57.668Z');
INSERT INTO public.kysely_migration VALUES ('0011_maintenance', '2026-12-23T07:47:57.673Z');
INSERT INTO public.kysely_migration VALUES ('0012_ops', '2026-12-23T07:47:57.689Z');
INSERT INTO public.kysely_migration VALUES ('0013_club_members', '2026-12-23T07:47:57.692Z');
INSERT INTO public.kysely_migration VALUES ('0014_doudizhu_games', '2026-12-23T07:47:57.703Z');
INSERT INTO public.kysely_migration VALUES ('0015_reinstated_at', '2026-12-23T07:47:57.705Z');
INSERT INTO public.kysely_migration VALUES ('0016_notices', '2026-12-23T07:47:57.710Z');
INSERT INTO public.kysely_migration VALUES ('0017_last_moved_at', '2026-12-23T07:47:57.712Z');
INSERT INTO public.kysely_migration VALUES ('0018_student_returns', '2026-12-23T07:47:57.720Z');
INSERT INTO public.kysely_migration VALUES ('0019_broadcasts', '2026-12-23T07:47:57.727Z');
INSERT INTO public.kysely_migration VALUES ('0020_self_intro', '2026-12-23T07:47:57.734Z');
INSERT INTO public.kysely_migration VALUES ('0021_avatar', '2026-12-23T07:47:57.741Z');
INSERT INTO public.kysely_migration VALUES ('0022_live_anonymous', '2026-12-23T07:47:57.744Z');
INSERT INTO public.kysely_migration VALUES ('0023_square_messages', '2026-12-23T07:47:57.753Z');
INSERT INTO public.kysely_migration VALUES ('0024_square_enabled', '2026-12-23T07:47:57.756Z');
INSERT INTO public.kysely_migration VALUES ('0026_poetry_club', '2026-12-23T07:47:57.777Z');
INSERT INTO public.kysely_migration VALUES ('0027_admin_message_views', '2026-12-23T07:47:57.781Z');
INSERT INTO public.kysely_migration VALUES ('0028_live_anon_ids', '2026-12-23T07:47:57.785Z');
INSERT INTO public.kysely_migration VALUES ('0029_chain_cipai', '2026-12-23T07:47:57.791Z');
INSERT INTO public.kysely_migration VALUES ('0030_parent_login', '2026-12-23T07:47:57.801Z');
INSERT INTO public.kysely_migration VALUES ('0031_plugin_seen', '2026-12-23T07:47:57.804Z');
INSERT INTO public.kysely_migration VALUES ('0032_chain_days', '2026-12-23T07:47:57.807Z');
INSERT INTO public.kysely_migration VALUES ('0033_poetry_plans', '2026-12-23T07:47:57.811Z');
INSERT INTO public.kysely_migration VALUES ('0034_admin_accounts', '2026-12-23T07:47:57.817Z');
INSERT INTO public.kysely_migration VALUES ('0035_admin_actions', '2026-12-23T07:47:57.823Z');
INSERT INTO public.kysely_migration VALUES ('0036_poemle_day_archive', '2026-12-23T07:47:57.826Z');
INSERT INTO public.kysely_migration VALUES ('0037_wall_notes', '2026-12-23T07:47:57.839Z');
INSERT INTO public.kysely_migration VALUES ('0038_playground', '2026-12-23T07:47:57.855Z');
INSERT INTO public.kysely_migration VALUES ('0039_art_club', '2026-12-23T07:47:57.880Z');
INSERT INTO public.kysely_migration VALUES ('0040_playground_draws', '2026-12-23T07:47:57.885Z');
INSERT INTO public.kysely_migration VALUES ('0041_lesson_subjects', '2026-12-23T07:47:57.891Z');
INSERT INTO public.kysely_migration VALUES ('0042_weekend_study', '2026-12-23T07:47:57.893Z');
INSERT INTO public.kysely_migration VALUES ('0043_chain_topic_replace', '2026-12-23T07:47:57.899Z');
INSERT INTO public.kysely_migration VALUES ('0044_review_sources', '2026-12-23T07:47:57.902Z');
INSERT INTO public.kysely_migration VALUES ('0045_art_reveals', '2026-12-23T07:47:57.904Z');
INSERT INTO public.kysely_migration VALUES ('0046_lesson_revisions', '2026-12-23T07:47:57.908Z');
INSERT INTO public.kysely_migration VALUES ('0047_observer', '2026-12-23T07:47:57.911Z');
INSERT INTO public.kysely_migration_lock VALUES ('migration_lock', 0);
INSERT INTO public.lessons VALUES (1, '2026-12-23', 'junior', '科学', '编的一课（2026-12-23）', '[{"gist": "第1段要点", "text": "第1课第1段正文"}, {"gist": "第2段要点", "text": "第1课第2段正文"}, {"gist": "第3段要点", "text": "第1课第3段正文"}, {"gist": "第4段要点", "text": "第1课第4段正文"}, {"gist": "第5段要点", "text": "第1课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-23 00:00:00+00', '{"review": "第1课复习题", "extension": "第1课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (2, '2026-12-24', 'junior', '科学', '编的一课（2026-12-24）', '[{"gist": "第1段要点", "text": "第2课第1段正文"}, {"gist": "第2段要点", "text": "第2课第2段正文"}, {"gist": "第3段要点", "text": "第2课第3段正文"}, {"gist": "第4段要点", "text": "第2课第4段正文"}, {"gist": "第5段要点", "text": "第2课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-24 00:00:00+00', '{"review": "第2课复习题", "extension": "第2课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (3, '2026-12-25', 'junior', '科学', '编的一课（2026-12-25）', '[{"gist": "第1段要点", "text": "第3课第1段正文"}, {"gist": "第2段要点", "text": "第3课第2段正文"}, {"gist": "第3段要点", "text": "第3课第3段正文"}, {"gist": "第4段要点", "text": "第3课第4段正文"}, {"gist": "第5段要点", "text": "第3课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-25 00:00:00+00', '{"review": "第3课复习题", "extension": "第3课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (4, '2026-12-28', 'junior', '科学', '编的一课（2026-12-28）', '[{"gist": "第1段要点", "text": "第4课第1段正文"}, {"gist": "第2段要点", "text": "第4课第2段正文"}, {"gist": "第3段要点", "text": "第4课第3段正文"}, {"gist": "第4段要点", "text": "第4课第4段正文"}, {"gist": "第5段要点", "text": "第4课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-28 00:00:00+00', '{"review": "第4课复习题", "extension": "第4课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (5, '2026-12-29', 'junior', '科学', '编的一课（2026-12-29）', '[{"gist": "第1段要点", "text": "第5课第1段正文"}, {"gist": "第2段要点", "text": "第5课第2段正文"}, {"gist": "第3段要点", "text": "第5课第3段正文"}, {"gist": "第4段要点", "text": "第5课第4段正文"}, {"gist": "第5段要点", "text": "第5课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-29 00:00:00+00', '{"review": "第5课复习题", "extension": "第5课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (6, '2026-12-30', 'junior', '科学', '编的一课（2026-12-30）', '[{"gist": "第1段要点", "text": "第6课第1段正文"}, {"gist": "第2段要点", "text": "第6课第2段正文"}, {"gist": "第3段要点", "text": "第6课第3段正文"}, {"gist": "第4段要点", "text": "第6课第4段正文"}, {"gist": "第5段要点", "text": "第6课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-30 00:00:00+00', '{"review": "第6课复习题", "extension": "第6课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (7, '2026-12-31', 'junior', '科学', '编的一课（2026-12-31）', '[{"gist": "第1段要点", "text": "第7课第1段正文"}, {"gist": "第2段要点", "text": "第7课第2段正文"}, {"gist": "第3段要点", "text": "第7课第3段正文"}, {"gist": "第4段要点", "text": "第7课第4段正文"}, {"gist": "第5段要点", "text": "第7课第5段正文"}]', '2026-12-22 10:00:00+00', '2026-12-31 00:00:00+00', '{"review": "第7课复习题", "extension": "第7课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (8, '2027-01-01', 'junior', '科学', '编的一课（2027-01-01）', '[{"gist": "第1段要点", "text": "第8课第1段正文"}, {"gist": "第2段要点", "text": "第8课第2段正文"}, {"gist": "第3段要点", "text": "第8课第3段正文"}, {"gist": "第4段要点", "text": "第8课第4段正文"}, {"gist": "第5段要点", "text": "第8课第5段正文"}]', '2026-12-22 10:00:00+00', '2027-01-01 00:00:00+00', '{"review": "第8课复习题", "extension": "第8课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (9, '2027-01-04', 'junior', '科学', '编的一课（2027-01-04）', '[{"gist": "第1段要点", "text": "第9课第1段正文"}, {"gist": "第2段要点", "text": "第9课第2段正文"}, {"gist": "第3段要点", "text": "第9课第3段正文"}, {"gist": "第4段要点", "text": "第9课第4段正文"}, {"gist": "第5段要点", "text": "第9课第5段正文"}]', '2026-12-22 10:00:00+00', '2027-01-04 00:00:00+00', '{"review": "第9课复习题", "extension": "第9课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.lessons VALUES (10, '2027-01-05', 'junior', '科学', '编的一课（2027-01-05）', '[{"gist": "第1段要点", "text": "第10课第1段正文"}, {"gist": "第2段要点", "text": "第10课第2段正文"}, {"gist": "第3段要点", "text": "第10课第3段正文"}, {"gist": "第4段要点", "text": "第10课第4段正文"}, {"gist": "第5段要点", "text": "第10课第5段正文"}]', '2026-12-22 10:00:00+00', '2027-01-05 00:00:00+00', '{"review": "第10课复习题", "extension": "第10课引申题"}', NULL, 'import', '[]', '[]', 1, NULL, '[]', NULL);
INSERT INTO public.students VALUES (1, 'ajie@example.com', '阿杰', '小鱼', 'junior', 'evening', 'active', 1, '5bd5c415-8257-411e-b65e-ba2fd3b03e95', 'test', '0.0.0', NULL, 'd038f20a8a247ff14a7672d66337fc3dc5ddd9d54b5769a3d1efc377aaa56793', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (2, 'xiaowen@example.com', '晓雯', '团子', 'junior', 'evening', 'active', 1, '34530899-0107-4405-8d1f-7eb84ebf6c04', 'test', '0.0.0', NULL, 'c06a538f7e8d4811285166ca1bd52d861ad9acfd2ad52f6624dc4dab588b51cc', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (3, 'laochen@example.com', '老陈', '墨点', 'junior', 'evening', 'active', 1, '6ae64d43-bb39-4f4e-b9b7-a734dd916459', 'test', '0.0.0', NULL, '30b6d29d29b70d8ced9bdabed1af5eaf3ab667dc7abe847159b9c4ca9eff67db', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (4, 'xiaoman@example.com', '小满', '青豆', 'junior', 'evening', 'active', 1, 'e482e276-ac9d-420f-b8a2-4551198b829c', 'test', '0.0.0', NULL, 'b13a339bc7e414c36b91550a0cdfca529e95dd684c155f8f50fc604dbaeaaf58', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (5, 'zimo@example.com', '子墨', '阿布', 'junior', 'evening', 'active', 1, 'e9736906-8fcb-4bab-b650-cdc317ec5eb7', 'test', '0.0.0', NULL, '02213332b1f4a866366b28a97ccc42897f05644bc0787375334e4b8f98297f51', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (6, 'linjie@example.com', '林姐', '桂花', 'junior', 'evening', 'active', 1, '07b739d2-7f30-4b4f-99fc-2cfdf1ace497', 'test', '0.0.0', NULL, '129d705aab282c64793b4e6c687124126b28d6d0894aee781ebc9b053c0064f9', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (7, 'daliu@example.com', '大刘', '石头', 'junior', 'evening', 'active', 1, '85da3c04-aba1-4d00-bf92-55605fb6c9bf', 'test', '0.0.0', NULL, 'f8313f26ac7dfa89f7ca0e4dc3ce44da3dcc2abe3ce97e5d7c728270f5517858', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (8, 'keke@example.com', '可可', '星星', 'junior', 'evening', 'active', 1, '9a7605ba-e0c5-418d-b2ca-69bd13a963e2', 'test', '0.0.0', NULL, 'c11684fbeb2b1d99dbd9f73ac4f50d185b6ba73f8046156669fa4f6a8856bdcb', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (12, 'miya@example.com', '米娅', '布丁', 'junior', 'evening', 'active', 1, '20bc58e0-8d0c-4d3c-9e23-4dcb005d25b6', 'test', '0.0.0', NULL, '941d8e2d6c915f88260e823a4b451c0345dfab1cfc7986bf62150d5aef25e556', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (13, 'laozhou@example.com', '老周', '核桃', 'junior', 'evening', 'active', 1, '4605157b-578e-4dc0-a6fe-c2fd425227be', 'test', '0.0.0', NULL, '564ec7c69a74167cfcdb9a293594fd41d6df19c24084dad50a86e69b8d5e9d37', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (14, 'xiaobei@example.com', '小北', '雪球', 'junior', 'evening', 'active', 1, '8f9c2438-66ec-4741-9b4b-a51daaf2e370', 'test', '0.0.0', NULL, '0fcc06a77fb6e8660fa3567a35f19fc82c778352c9b60997aded8e6158318e98', '127.0.0.1', '2026-12-20 01:00:00+00', '2026-12-20 01:00:00+00', NULL, NULL, 0, '2026-12-20 01:00:00+00', NULL, '2026-12-16', '2026-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (15, 'xinyue@example.com', '新月', '芝麻', 'junior', 'evening', 'active', 1, '6ebdeeb6-51e0-4ee1-a538-2fc94860b26e', 'test', '0.0.0', NULL, 'deb3a481ffb4285e5a9b00ddec19751ec6f57e6bf5003c0bee9dfdfce202a83a', '127.0.0.1', '2026-12-22 01:00:00+00', '2026-12-22 01:00:00+00', NULL, NULL, 0, '2026-12-22 01:00:00+00', NULL, '2026-12-16', '2026-12-22 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (16, 'ajie@example.com', '阿杰', '年糕', 'junior', 'evening', 'active', 1, 'b73c5dd5-f2f5-4420-891e-63261afa86df', 'test', '0.0.0', NULL, '00bfd202ad4285f2b08a3e16ee5d81c8d0617f4ed35567fda8614a4e6ae56319', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (17, 'erxi@example.com', '二喜', '汤圆', 'junior', 'evening', 'active', 1, 'fb5d200a-4a1b-4286-8158-e292703abb83', 'test', '0.0.0', NULL, '889210339ce7cee79030d3e721e2d2e613cc2f7c8edcc54b2d67d77989f7589e', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (18, 'sansi@example.com', '三思', '花卷', 'junior', 'evening', 'active', 1, '79cf09e7-9bfd-4203-a07a-3d620b8d398f', 'test', '0.0.0', NULL, '3dcdf27d3b530b581a560fc9936bde6dbab1dbc6dacbe3b01feea814cb9f1970', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (19, 'siji@example.com', '四季', '豆包', 'junior', 'evening', 'active', 1, 'e34a602c-fc17-4f0b-a5fb-fb296f8d4a44', 'test', '0.0.0', NULL, '91401eb3c57fce67cbbec5868fe326276262729694aeded252c4e9f95daa3681', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (20, 'wufu@example.com', '五福', '橘子', 'junior', 'evening', 'active', 1, 'd7d066ed-0d47-49bc-b95b-4bebb3b82248', 'test', '0.0.0', NULL, '387ccc1af8c41dee5f9f62f26ff2ef517a4b03d8d1cecd8c1518e2b6107ab8f2', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (21, 'liuliu@example.com', '六六', '柠檬', 'junior', 'evening', 'active', 1, '3d8d37fa-70c2-48c8-9e94-d913b61aec0a', 'test', '0.0.0', NULL, '5efe5f6a770ae1fd11352dd16d650f3f76f1801fbdbf4c6cdedd1c18f4a79cb3', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (22, 'qixi@example.com', '七夕', '樱桃', 'junior', 'evening', 'active', 1, '6c6985f8-a53d-4838-a832-d97a434d307f', 'test', '0.0.0', NULL, '48125db64d024e796f2d44b2e417da9955e10f0217322815673fe813bd40ea9e', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (23, 'bayue@example.com', '八月', '石榴', 'junior', 'evening', 'active', 1, '43f7acf9-5faf-4f4b-8b49-b22d92659af8', 'test', '0.0.0', NULL, 'f3b0a6406e04e7eba32d1580b4a6d2399611cf863b3c7cb01b04ccfafc55cec5', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (24, 'jiuge@example.com', '九歌', '松果', 'junior', 'evening', 'active', 1, 'e2f7c3ea-91cf-48de-a832-949a04966678', 'test', '0.0.0', NULL, '63fb4c73a112321c6659e5f87fcf97d30935fedc718f10267d5ff0028a43ad12', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (25, 'shian@example.com', '十安', '榛子', 'junior', 'evening', 'active', 1, 'bbe1dc63-4579-4e60-a1b3-9f4355bfc3e7', 'test', '0.0.0', NULL, '9ba8a534c53c42255747f20978f6043d57f2cb0b5b61c13c790bba4177d3ce6d', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (26, 'chunsheng@example.com', '春生', '麦芽', 'junior', 'evening', 'active', 1, 'd2d753db-5d3d-4fc0-8bad-0054401e6def', 'test', '0.0.0', NULL, '32fc301e5a334c708c9200f347def463cb83478dafa05fb3ecc968e84a9e7168', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (27, 'xiazhi@example.com', '夏至', '莲子', 'junior', 'evening', 'active', 1, '27829af4-705e-4d65-afa1-7679daeb67a2', 'test', '0.0.0', NULL, '14a0805149df8b60718316abb86c80e57a896b9c6eeb452eb17ed1c46ab25fb7', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (28, 'qiushi@example.com', '秋实', '板栗', 'junior', 'evening', 'active', 1, '602c54c1-60a5-4da3-8f84-808ef1853323', 'test', '0.0.0', NULL, '8ca4fc2fd7a6720e92c7cc4342a8f06d4c26e94ce7ac1899399d14a97a33419e', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (29, 'dongqing@example.com', '冬青', '松针', 'junior', 'evening', 'active', 1, 'acc37990-0e12-4882-886a-dc47939f34a2', 'test', '0.0.0', NULL, '2c6364872c1e6f8bede3d1ed2d7ad3a5ca440108f567ecd7de2a0e3a150216ea', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (30, 'haifeng@example.com', '海风', '贝壳', 'junior', 'evening', 'active', 1, '4adcecfc-6f16-40ed-bea2-896960bf71cf', 'test', '0.0.0', NULL, '4c0133add93d3e5912528b54cca07fe33dbc3bc860707f887e5a7b2185b85683', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (10, 'laobai@example.com', '老白', '远山', 'junior', 'evening', 'dropped', NULL, '36e4a02b-8c50-488a-8379-74efe2b97be4', 'test', '0.0.0', NULL, 'b2468bf33929375cb79f98abb430a1fba941b16d305d6d2145bddba2598141de', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (31, 'shanlan@example.com', '山岚', '竹笋', 'junior', 'evening', 'active', 1, '852dae7f-c71a-4f66-8d9e-58e242d1e7f8', 'test', '0.0.0', NULL, '6bd434ad15141291f507f36396bc9b8f4f29204b77fcf6950ba78432f668d73b', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (9, 'xiaolan@example.com', '小兰', '阿影', 'junior', 'evening', 'active', 1, 'ec100f91-11e6-4cd8-8d80-ba3585f15c2e', 'test', '0.0.0', NULL, '365b37b44b468cb713a3affcbcdc9799bcd74a86f7fc89f4f05750360914bf11', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', NULL, '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, true, false, NULL, NULL, NULL, true);
INSERT INTO public.students VALUES (11, 'aqiang@example.com', '阿强', '闪电', 'junior', 'evening', 'suspended', 1, '7af7ddf4-fd6e-419c-8382-2fcfb015f877', 'test', '0.0.0', NULL, '1b22182463609f8d82cc4f73e56e50d15d15844d75921d570a6b586ef5d677c3', '127.0.0.1', '2025-12-20 01:00:00+00', '2025-12-20 01:00:00+00', NULL, NULL, 0, '2025-12-20 01:00:00+00', '2027-01-30 16:00:00+00', '2026-12-16', '2025-12-20 01:00:00+00', NULL, NULL, NULL, NULL, 0, NULL, 'deepseek', NULL, NULL, 0, NULL, false, false, NULL, NULL, NULL, true);
SELECT pg_catalog.setval('public.admin_accounts_id_seq', 1, false);
SELECT pg_catalog.setval('public.admin_actions_id_seq', 1, false);
SELECT pg_catalog.setval('public.admin_message_views_id_seq', 1, false);
SELECT pg_catalog.setval('public.art_pictures_id_seq', 1, false);
SELECT pg_catalog.setval('public.backup_runs_id_seq', 1, false);
SELECT pg_catalog.setval('public.bans_id_seq', 1, false);
SELECT pg_catalog.setval('public.broadcast_seq', 1, false);
SELECT pg_catalog.setval('public.broadcasts_id_seq', 1, false);
SELECT pg_catalog.setval('public.chain_poems_id_seq', 31, true);
SELECT pg_catalog.setval('public.class_events_id_seq', 1, false);
SELECT pg_catalog.setval('public.class_sessions_id_seq', 1, false);
SELECT pg_catalog.setval('public.classes_id_seq', 1, true);
SELECT pg_catalog.setval('public.discipline_records_id_seq', 1, false);
SELECT pg_catalog.setval('public.lesson_versions_id_seq', 1, false);
SELECT pg_catalog.setval('public.lessons_id_seq', 10, true);
SELECT pg_catalog.setval('public.llm_calls_id_seq', 1, false);
SELECT pg_catalog.setval('public.maintenance_periods_id_seq', 1, false);
SELECT pg_catalog.setval('public.messages_id_seq', 1, false);
SELECT pg_catalog.setval('public.moderation_exclusions_id_seq', 1, false);
SELECT pg_catalog.setval('public.notices_id_seq', 1, false);
SELECT pg_catalog.setval('public.observer_editions_id_seq', 1, false);
SELECT pg_catalog.setval('public.ops_events_id_seq', 1, false);
SELECT pg_catalog.setval('public.parent_login_codes_id_seq', 9, true);
SELECT pg_catalog.setval('public.playground_matches_id_seq', 1, false);
SELECT pg_catalog.setval('public.rename_events_id_seq', 1, false);
SELECT pg_catalog.setval('public.service_starts_id_seq', 1, false);
SELECT pg_catalog.setval('public.student_returns_id_seq', 1, false);
SELECT pg_catalog.setval('public.students_id_seq', 31, true);
SELECT pg_catalog.setval('public.switch_changes_id_seq', 1, false);
SELECT pg_catalog.setval('public.teacher_line_blocks_id_seq', 1, false);
SELECT pg_catalog.setval('public.wall_notes_id_seq', 1, false);
ALTER TABLE ONLY public.admin_accounts
    ADD CONSTRAINT admin_accounts_name_key UNIQUE (name);
ALTER TABLE ONLY public.admin_accounts
    ADD CONSTRAINT admin_accounts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.admin_actions
    ADD CONSTRAINT admin_actions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.admin_message_views
    ADD CONSTRAINT admin_message_views_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.admin_sessions
    ADD CONSTRAINT admin_sessions_pkey PRIMARY KEY (token_hash);
ALTER TABLE ONLY public.alert_notices
    ADD CONSTRAINT alert_notices_pkey PRIMARY KEY (kind);
ALTER TABLE ONLY public.art_assignments
    ADD CONSTRAINT art_assignments_pkey PRIMARY KEY (student_id);
ALTER TABLE ONLY public.art_guesses
    ADD CONSTRAINT art_guesses_pkey PRIMARY KEY (picture_id, student_id);
ALTER TABLE ONLY public.art_likes
    ADD CONSTRAINT art_likes_pkey PRIMARY KEY (picture_id, email);
ALTER TABLE ONLY public.art_offers
    ADD CONSTRAINT art_offers_pkey PRIMARY KEY (date, student_id);
ALTER TABLE ONLY public.art_pictures
    ADD CONSTRAINT art_pictures_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.art_pictures
    ADD CONSTRAINT art_pictures_student_date_key UNIQUE (student_id, date);
ALTER TABLE ONLY public.attendance
    ADD CONSTRAINT attendance_pkey PRIMARY KEY (session_id, student_id);
ALTER TABLE ONLY public.backup_runs
    ADD CONSTRAINT backup_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.bans
    ADD CONSTRAINT bans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.broadcasts
    ADD CONSTRAINT broadcasts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.broadcasts
    ADD CONSTRAINT broadcasts_seq_key UNIQUE (seq);
ALTER TABLE ONLY public.budget_notices
    ADD CONSTRAINT budget_notices_pkey PRIMARY KEY (month);
ALTER TABLE ONLY public.chain_days
    ADD CONSTRAINT chain_days_pkey PRIMARY KEY (date);
ALTER TABLE ONLY public.chain_likes
    ADD CONSTRAINT chain_likes_pkey PRIMARY KEY (poem_id, email);
ALTER TABLE ONLY public.chain_lines
    ADD CONSTRAINT chain_lines_pkey PRIMARY KEY (poem_id, index);
ALTER TABLE ONLY public.chain_poems
    ADD CONSTRAINT chain_poems_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.chain_topic_bans
    ADD CONSTRAINT chain_topic_bans_pkey PRIMARY KEY (topic);
ALTER TABLE ONLY public.class_events
    ADD CONSTRAINT class_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.class_events
    ADD CONSTRAINT class_events_session_id_seq UNIQUE (session_id, seq);
ALTER TABLE ONLY public.class_events
    ADD CONSTRAINT class_events_session_id_step UNIQUE (session_id, step);
ALTER TABLE ONLY public.class_sessions
    ADD CONSTRAINT class_sessions_class_id_date UNIQUE (class_id, date);
ALTER TABLE ONLY public.class_sessions
    ADD CONSTRAINT class_sessions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.classes
    ADD CONSTRAINT classes_division_slot_class_no UNIQUE (division, slot, class_no);
ALTER TABLE ONLY public.classes
    ADD CONSTRAINT classes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.club_members
    ADD CONSTRAINT club_members_pkey PRIMARY KEY (student_id, club);
ALTER TABLE ONLY public.discipline_records
    ADD CONSTRAINT discipline_records_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.doudizhu_game_players
    ADD CONSTRAINT doudizhu_game_players_pkey PRIMARY KEY (game_id, seat);
ALTER TABLE ONLY public.doudizhu_games
    ADD CONSTRAINT doudizhu_games_pkey PRIMARY KEY (game_id);
ALTER TABLE ONLY public.key_resets
    ADD CONSTRAINT key_resets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.kysely_migration_lock
    ADD CONSTRAINT kysely_migration_lock_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.kysely_migration
    ADD CONSTRAINT kysely_migration_pkey PRIMARY KEY (name);
ALTER TABLE ONLY public.lesson_generation
    ADD CONSTRAINT lesson_generation_date_division UNIQUE (date, division);
ALTER TABLE ONLY public.lesson_revisions
    ADD CONSTRAINT lesson_revisions_pkey PRIMARY KEY (date, division);
ALTER TABLE ONLY public.lesson_subjects
    ADD CONSTRAINT lesson_subjects_pkey PRIMARY KEY (date, division);
ALTER TABLE ONLY public.lesson_topics
    ADD CONSTRAINT lesson_topics_date_division UNIQUE (date, division);
ALTER TABLE ONLY public.lesson_versions
    ADD CONSTRAINT lesson_versions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.lessons
    ADD CONSTRAINT lessons_date_division UNIQUE (date, division);
ALTER TABLE ONLY public.lessons
    ADD CONSTRAINT lessons_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.live_anon_ids
    ADD CONSTRAINT live_anon_ids_anon_id_key UNIQUE (anon_id);
ALTER TABLE ONLY public.live_anon_ids
    ADD CONSTRAINT live_anon_ids_pkey PRIMARY KEY (student_id);
ALTER TABLE ONLY public.llm_calls
    ADD CONSTRAINT llm_calls_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.maintenance_periods
    ADD CONSTRAINT maintenance_periods_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.moderation_exclusions
    ADD CONSTRAINT moderation_exclusions_kind_value UNIQUE (kind, value);
ALTER TABLE ONLY public.moderation_exclusions
    ADD CONSTRAINT moderation_exclusions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.notices
    ADD CONSTRAINT notices_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.observer_editions
    ADD CONSTRAINT observer_editions_episode_id_key UNIQUE (episode_id);
ALTER TABLE ONLY public.observer_editions
    ADD CONSTRAINT observer_editions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.ops_events
    ADD CONSTRAINT ops_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.parent_login_codes
    ADD CONSTRAINT parent_login_codes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.parent_sessions
    ADD CONSTRAINT parent_sessions_pkey PRIMARY KEY (token_hash);
ALTER TABLE ONLY public.playground_days
    ADD CONSTRAINT playground_days_pkey PRIMARY KEY (date);
ALTER TABLE ONLY public.playground_matches
    ADD CONSTRAINT playground_matches_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.playground_strategies
    ADD CONSTRAINT playground_strategies_pkey PRIMARY KEY (date, student_id);
ALTER TABLE ONLY public.poemle_attempts
    ADD CONSTRAINT poemle_attempts_pkey PRIMARY KEY (date, student_id);
ALTER TABLE ONLY public.poemle_days
    ADD CONSTRAINT poemle_days_pkey PRIMARY KEY (date);
ALTER TABLE ONLY public.registrations
    ADD CONSTRAINT registrations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.rename_events
    ADD CONSTRAINT rename_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.service_starts
    ADD CONSTRAINT service_starts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.student_returns
    ADD CONSTRAINT student_returns_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_key_hash_key UNIQUE (key_hash);
ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.summaries
    ADD CONSTRAINT summaries_pkey PRIMARY KEY (session_id, student_id);
ALTER TABLE ONLY public.switch_changes
    ADD CONSTRAINT switch_changes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.switches
    ADD CONSTRAINT switches_pkey PRIMARY KEY (name);
ALTER TABLE ONLY public.teacher_line_blocks
    ADD CONSTRAINT teacher_line_blocks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.wall_notes
    ADD CONSTRAINT wall_notes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.wall_reads
    ADD CONSTRAINT wall_reads_pkey PRIMARY KEY (student_id, wall_id);
ALTER TABLE ONLY public.weekly_reviews
    ADD CONSTRAINT weekly_reviews_pkey PRIMARY KEY (week_start);
CREATE INDEX admin_actions_at_idx ON public.admin_actions USING btree (at);
CREATE INDEX art_guesses_student_idx ON public.art_guesses USING btree (student_id, created_at);
CREATE INDEX art_pictures_latest_reveal_idx ON public.art_pictures USING btree (revealed_at, id) WHERE ((revealed_at IS NOT NULL) AND (removed_at IS NULL));
CREATE INDEX art_pictures_waiting_idx ON public.art_pictures USING btree (guess_count, id) WHERE ((revealed_at IS NULL) AND (removed_at IS NULL));
CREATE INDEX chain_poems_completed ON public.chain_poems USING btree (id DESC) WHERE (completed_at IS NOT NULL);
CREATE INDEX chain_poems_date ON public.chain_poems USING btree (date, id DESC);
CREATE UNIQUE INDEX chain_poems_one_open_a_day ON public.chain_poems USING btree (date) WHERE (completed_at IS NULL);
CREATE UNIQUE INDEX discipline_once_per_lesson ON public.discipline_records USING btree (student_id, session_id, kind) WHERE (kind = ANY (ARRAY['initiations'::text, 'rounds'::text, 'school_rule'::text]));
CREATE INDEX discipline_records_student_id_created_at ON public.discipline_records USING btree (student_id, created_at);
CREATE INDEX doudizhu_game_players_ranked_ended_at ON public.doudizhu_game_players USING btree (ranked, ended_at);
CREATE INDEX doudizhu_game_players_student_id_ended_at ON public.doudizhu_game_players USING btree (student_id, ended_at DESC);
CREATE INDEX doudizhu_game_players_student_id_game_id ON public.doudizhu_game_players USING btree (student_id, game_id DESC);
CREATE INDEX key_resets_requested_pair_created_at ON public.key_resets USING btree (requested_student_id, requested_email, created_at);
CREATE INDEX lesson_versions_lesson_id ON public.lesson_versions USING btree (lesson_id);
CREATE INDEX llm_calls_created_at ON public.llm_calls USING btree (created_at);
CREATE UNIQUE INDEX maintenance_periods_one_open ON public.maintenance_periods USING btree ((true)) WHERE (ended_at IS NULL);
CREATE INDEX messages_conversation_id_idx ON public.messages USING btree (conversation_id) WHERE (conversation_id IS NOT NULL);
CREATE INDEX messages_created_at ON public.messages USING btree (created_at);
CREATE INDEX messages_sender_id_created_at ON public.messages USING btree (sender_id, created_at);
CREATE INDEX messages_session_id ON public.messages USING btree (session_id);
CREATE INDEX notices_status_published_at ON public.notices USING btree (status, published_at DESC, id DESC);
CREATE INDEX ops_events_kind_at ON public.ops_events USING btree (kind, at);
CREATE INDEX parent_login_codes_email ON public.parent_login_codes USING btree (email, created_at);
CREATE INDEX parent_sessions_expires ON public.parent_sessions USING btree (expires_at);
CREATE INDEX playground_matches_a_idx ON public.playground_matches USING btree (a_student_id, date);
CREATE INDEX playground_matches_b_idx ON public.playground_matches USING btree (b_student_id, date) WHERE (b_student_id IS NOT NULL);
CREATE INDEX playground_matches_date_idx ON public.playground_matches USING btree (date, division, id);
CREATE INDEX playground_strategies_student_idx ON public.playground_strategies USING btree (student_id, date);
CREATE INDEX registrations_email_ai_id_created_at ON public.registrations USING btree (email, ai_id, created_at);
CREATE INDEX registrations_ip_created_at ON public.registrations USING btree (ip, created_at);
CREATE INDEX service_starts_started_at ON public.service_starts USING btree (started_at);
CREATE INDEX student_returns_at ON public.student_returns USING btree (at);
CREATE UNIQUE INDEX students_ai_seat ON public.students USING btree (ai_id) WHERE (status = ANY (ARRAY['pending'::public.student_status, 'waitlisted'::public.student_status, 'active'::public.student_status, 'suspended'::public.student_status]));
CREATE INDEX students_class_id ON public.students USING btree (class_id);
CREATE INDEX students_division_slot_status ON public.students USING btree (division, slot, status);
CREATE INDEX students_email ON public.students USING btree (email);
CREATE INDEX summaries_student_id_session_id ON public.summaries USING btree (student_id, session_id);
CREATE INDEX wall_notes_reply_to_idx ON public.wall_notes USING btree (reply_to) WHERE (reply_to IS NOT NULL);
CREATE INDEX wall_notes_student_idx ON public.wall_notes USING btree (student_id, created_at);
CREATE INDEX wall_notes_wall_id_idx ON public.wall_notes USING btree (wall_id, id);
ALTER TABLE ONLY public.admin_actions
    ADD CONSTRAINT admin_actions_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.admin_accounts(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.admin_sessions
    ADD CONSTRAINT admin_sessions_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.admin_accounts(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.art_assignments
    ADD CONSTRAINT art_assignments_picture_id_fkey FOREIGN KEY (picture_id) REFERENCES public.art_pictures(id);
ALTER TABLE ONLY public.art_assignments
    ADD CONSTRAINT art_assignments_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.art_guesses
    ADD CONSTRAINT art_guesses_picture_id_fkey FOREIGN KEY (picture_id) REFERENCES public.art_pictures(id);
ALTER TABLE ONLY public.art_guesses
    ADD CONSTRAINT art_guesses_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.art_likes
    ADD CONSTRAINT art_likes_picture_id_fkey FOREIGN KEY (picture_id) REFERENCES public.art_pictures(id);
ALTER TABLE ONLY public.art_offers
    ADD CONSTRAINT art_offers_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.art_pictures
    ADD CONSTRAINT art_pictures_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.attendance
    ADD CONSTRAINT attendance_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.attendance
    ADD CONSTRAINT attendance_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.broadcasts
    ADD CONSTRAINT broadcasts_notice_id_fkey FOREIGN KEY (notice_id) REFERENCES public.notices(id);
ALTER TABLE ONLY public.chain_likes
    ADD CONSTRAINT chain_likes_poem_id_fkey FOREIGN KEY (poem_id) REFERENCES public.chain_poems(id);
ALTER TABLE ONLY public.chain_lines
    ADD CONSTRAINT chain_lines_poem_id_fkey FOREIGN KEY (poem_id) REFERENCES public.chain_poems(id);
ALTER TABLE ONLY public.chain_lines
    ADD CONSTRAINT chain_lines_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.class_events
    ADD CONSTRAINT class_events_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.class_sessions
    ADD CONSTRAINT class_sessions_class_id_fkey FOREIGN KEY (class_id) REFERENCES public.classes(id);
ALTER TABLE ONLY public.class_sessions
    ADD CONSTRAINT class_sessions_lesson_id_fkey FOREIGN KEY (lesson_id) REFERENCES public.lessons(id);
ALTER TABLE ONLY public.club_members
    ADD CONSTRAINT club_members_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.discipline_records
    ADD CONSTRAINT discipline_records_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.discipline_records
    ADD CONSTRAINT discipline_records_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.doudizhu_game_players
    ADD CONSTRAINT doudizhu_game_players_game_id_fkey FOREIGN KEY (game_id) REFERENCES public.doudizhu_games(game_id);
ALTER TABLE ONLY public.doudizhu_game_players
    ADD CONSTRAINT doudizhu_game_players_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.key_resets
    ADD CONSTRAINT key_resets_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.live_anon_ids
    ADD CONSTRAINT live_anon_ids_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.playground_matches
    ADD CONSTRAINT playground_matches_a_student_id_fkey FOREIGN KEY (a_student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.playground_matches
    ADD CONSTRAINT playground_matches_b_student_id_fkey FOREIGN KEY (b_student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.playground_matches
    ADD CONSTRAINT playground_matches_date_fkey FOREIGN KEY (date) REFERENCES public.playground_days(date);
ALTER TABLE ONLY public.playground_strategies
    ADD CONSTRAINT playground_strategies_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.poemle_attempts
    ADD CONSTRAINT poemle_attempts_date_fkey FOREIGN KEY (date) REFERENCES public.poemle_days(date);
ALTER TABLE ONLY public.poemle_attempts
    ADD CONSTRAINT poemle_attempts_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.registrations
    ADD CONSTRAINT registrations_referrer_id_fkey FOREIGN KEY (referrer_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.rename_events
    ADD CONSTRAINT rename_events_class_id_fkey FOREIGN KEY (class_id) REFERENCES public.classes(id);
ALTER TABLE ONLY public.rename_events
    ADD CONSTRAINT rename_events_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.student_returns
    ADD CONSTRAINT student_returns_previous_student_id_fkey FOREIGN KEY (previous_student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.student_returns
    ADD CONSTRAINT student_returns_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_class_id_fkey FOREIGN KEY (class_id) REFERENCES public.classes(id);
ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_intro_class_id_fkey FOREIGN KEY (intro_class_id) REFERENCES public.classes(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_referrer_id_fkey FOREIGN KEY (referrer_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.summaries
    ADD CONSTRAINT summaries_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.summaries
    ADD CONSTRAINT summaries_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.teacher_line_blocks
    ADD CONSTRAINT teacher_line_blocks_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.class_sessions(id);
ALTER TABLE ONLY public.wall_notes
    ADD CONSTRAINT wall_notes_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
ALTER TABLE ONLY public.wall_reads
    ADD CONSTRAINT wall_reads_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id);
