ALTER TABLE `run_messages` ADD `run_step_id` text;--> statement-breakpoint
ALTER TABLE `steps` ADD `depends_on` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- Existing processes ran their steps one after the other: each step depends on the previous one.
UPDATE `steps` SET `depends_on` = json_array(
  (SELECT `prev`.`id` FROM `steps` AS `prev`
   WHERE `prev`.`process_id` = `steps`.`process_id` AND `prev`.`order` = `steps`.`order` - 1)
) WHERE `order` > 0;
