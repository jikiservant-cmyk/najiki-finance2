-- Private planner tasks. This migration does not modify existing tables.
CREATE TABLE public."planner_tasks" (
    "owner_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "planner_tasks_pkey" PRIMARY KEY ("owner_id", "id"),
    CONSTRAINT "planner_tasks_category_check" CHECK ("category" IN ('skill', 'biz', 'ops'))
);
CREATE INDEX "planner_tasks_owner_id_day_created_at_idx" ON public."planner_tasks"("owner_id", "day", "created_at");
ALTER TABLE public."planner_tasks" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."planner_tasks" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."planner_tasks" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."planner_tasks" FROM authenticated;
  END IF;
END $$;
