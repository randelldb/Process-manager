ALTER TABLE `run_messages` ADD `run_step_id` text;--> statement-breakpoint
ALTER TABLE `steps` ADD `parallel` integer DEFAULT false NOT NULL;