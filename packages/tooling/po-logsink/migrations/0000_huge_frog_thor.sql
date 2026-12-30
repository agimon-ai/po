CREATE TABLE `logs` (
	`id` text PRIMARY KEY NOT NULL,
	`timestamp` integer NOT NULL,
	`level` text NOT NULL,
	`message` text NOT NULL,
	`trace_id` text,
	`span_id` text,
	`parent_span_id` text,
	`service` text NOT NULL,
	`hostname` text,
	`pid` integer,
	`metadata` text,
	`error_type` text,
	`error_message` text,
	`error_stack` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `logs_timestamp_idx` ON `logs` (`timestamp`);--> statement-breakpoint
CREATE INDEX `logs_level_idx` ON `logs` (`level`);--> statement-breakpoint
CREATE INDEX `logs_trace_id_idx` ON `logs` (`trace_id`);--> statement-breakpoint
CREATE INDEX `logs_span_id_idx` ON `logs` (`span_id`);--> statement-breakpoint
CREATE INDEX `logs_parent_span_id_idx` ON `logs` (`parent_span_id`);--> statement-breakpoint
CREATE INDEX `logs_service_idx` ON `logs` (`service`);--> statement-breakpoint
CREATE INDEX `logs_error_type_idx` ON `logs` (`error_type`);