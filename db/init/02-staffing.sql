-- Staffing needs: how many of each role are needed on each day of the week.
-- Used to create unfilled shifts automatically. Runs on new databases and,
-- once, on databases created before this table existed (see initSchema.ts).

CREATE TABLE IF NOT EXISTS `staffing_requirements` (
  `requirement_id` int PRIMARY KEY AUTO_INCREMENT,
  `day_of_week` tinyint NOT NULL COMMENT '0 = Monday ... 6 = Sunday',
  `role` ENUM ('chef', 'kitchen_porter', 'waiter', 'bartender', 'host', 'receptionist', 'housekeeping') NOT NULL,
  `start_time` time NOT NULL,
  `end_time` time NOT NULL COMMENT 'at or before start_time = finishes the next day',
  `quantity` tinyint NOT NULL,
  CHECK (`day_of_week` BETWEEN 0 AND 6),
  CHECK (`quantity` BETWEEN 1 AND 50),
  CHECK (`end_time` <> `start_time`)
);

-- Audit log entries for changes to the staffing needs
ALTER TABLE `audit_logs` MODIFY `entity_type`
  ENUM ('shift', 'roster', 'availability', 'staff', 'staff_role', 'staffing') NOT NULL;
