CREATE TABLE `protected_memory_markers` (
	`bot_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`authority_id` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "protected_memory_markers_state_check" CHECK("protected_memory_markers"."state" in ('migrating', 'protected', 'retired')),
	CONSTRAINT "protected_memory_markers_revision_check" CHECK("protected_memory_markers"."revision" >= 0)
);
