ALTER TABLE `steps` ADD `depends_on` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- Turn the order (and the short-lived "parallel" flag) into dependencies. Steps form groups: a
-- step starts a new group unless it is parallel (the first step always does). Every step depends
-- on all steps of the group before it, so sequential processes depend on the previous step.
UPDATE `steps` SET `depends_on` = (
  WITH `grouped` AS (
    SELECT `s`.`id`, `s`.`process_id`, (
      SELECT count(*) FROM `steps` AS `q`
      WHERE `q`.`process_id` = `s`.`process_id` AND `q`.`order` <= `s`.`order`
        AND (`q`.`parallel` = 0 OR `q`.`order` = 0)
    ) AS `grp`
    FROM `steps` AS `s`
  )
  SELECT json_group_array(`p`.`id`)
  FROM `grouped` AS `p`, `grouped` AS `me`
  WHERE `me`.`id` = `steps`.`id` AND `p`.`process_id` = `me`.`process_id` AND `p`.`grp` = `me`.`grp` - 1
);--> statement-breakpoint
ALTER TABLE `steps` DROP COLUMN `parallel`;
