-- Monetary terms are immutable. Retire a plan and publish another to change its price.
CREATE TABLE membership_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(64) NOT NULL UNIQUE,
  name varchar(100) NOT NULL,
  period_days integer NOT NULL CHECK (period_days BETWEEN 1 AND 366),
  price_coins integer NOT NULL CHECK (price_coins BETWEEN 1 AND 100000000),
  price_points integer CHECK (price_points BETWEEN 1 AND 100000000),
  reward_points integer NOT NULL DEFAULT 0 CHECK (reward_points BETWEEN 0 AND 1000000),
  available boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE membership_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES membership_plans(id),
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','refunded')),
  method varchar(12) NOT NULL CHECK (method IN ('wallet','points')),
  amount integer NOT NULL CHECK (amount > 0),
  auto_renew boolean NOT NULL DEFAULT false CHECK (NOT auto_renew OR (status='active' AND method='wallet')),
  reason varchar(64),
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK(expires_at > started_at),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX membership_one_active ON membership_subscriptions(user_id) WHERE status='active';
--> statement-breakpoint
CREATE INDEX membership_due ON membership_subscriptions(status,expires_at);
--> statement-breakpoint
CREATE TABLE membership_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES membership_subscriptions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method varchar(12) NOT NULL CHECK (method IN ('wallet','points')),
  amount integer NOT NULL CHECK (amount > 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK(ends_at > starts_at),
  renewal boolean NOT NULL,
  auto_renew_authorized boolean NOT NULL,
  reward_points integer NOT NULL DEFAULT 0 CHECK (reward_points >= 0),
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(subscription_id, starts_at)
);
--> statement-breakpoint
CREATE INDEX membership_periods_user ON membership_periods(user_id,created_at);
--> statement-breakpoint
CREATE TABLE reward_point_accounts (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE reward_point_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind varchar(16) NOT NULL CHECK (kind IN ('adjustment','earn','redeem','refund')),
  delta integer NOT NULL CHECK (delta<>0 AND
    (kind='adjustment' OR (kind='redeem' AND delta<0) OR (kind IN ('earn','refund') AND delta>0))),
  balance_after integer NOT NULL CHECK (balance_after>=0),
  reference_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, kind, reference_id)
);
--> statement-breakpoint
CREATE INDEX reward_point_entries_user ON reward_point_entries(user_id,created_at);
