-- Additive private planner data only; existing tasks and finance tables are untouched.
CREATE TABLE public."planner_notes" (
  "owner_id" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "went_well" TEXT NOT NULL DEFAULT '',
  "improve" TEXT NOT NULL DEFAULT '',
  CONSTRAINT "planner_notes_pkey" PRIMARY KEY ("owner_id", "day")
);
CREATE TABLE public."planner_habits" (
  "owner_id" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "start_day" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "planner_habits_pkey" PRIMARY KEY ("owner_id", "id"),
  CONSTRAINT "planner_habits_category_check" CHECK ("category" IN ('skill', 'biz', 'ops'))
);
CREATE TABLE public."planner_habit_occurrences" (
  "owner_id" TEXT NOT NULL,
  "habit_id" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  CONSTRAINT "planner_habit_occurrences_pkey" PRIMARY KEY ("owner_id", "habit_id", "day")
);
ALTER TABLE public."planner_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."planner_habits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."planner_habit_occurrences" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."planner_notes", public."planner_habits", public."planner_habit_occurrences" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."planner_notes", public."planner_habits", public."planner_habit_occurrences" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."planner_notes", public."planner_habits", public."planner_habit_occurrences" FROM authenticated;
  END IF;
END $$;
