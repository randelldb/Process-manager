ALTER TABLE `human_requests` ADD `tool_call_id` text;--> statement-breakpoint
ALTER TABLE `human_requests` ADD `applied` integer DEFAULT false NOT NULL;