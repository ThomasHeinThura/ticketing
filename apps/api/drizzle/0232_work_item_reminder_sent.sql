CREATE TABLE "work_item_reminder_sent" (
	"work_item_id" text NOT NULL,
	"reminder_type" text NOT NULL,
	"sent_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_reminder_sent_pkey" PRIMARY KEY("work_item_id","reminder_type")
);
--> statement-breakpoint
ALTER TABLE "work_item_reminder_sent" ADD CONSTRAINT "work_item_reminder_sent_work_item_id_work_item_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE cascade;
