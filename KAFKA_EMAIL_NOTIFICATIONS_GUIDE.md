# Sending email with Kafka

This guide describes the repository's asynchronous email-notification flow:
how to start Kafka locally, how the User Service publishes messages, how the
Notification Service consumes them, and how to explain the design in an
interview.

Relevant code:

- `docker-compose.yml` defines Zookeeper, Kafka, and Kafka UI containers.
- `shared/constants/kafka-topics.js` defines the producer topic names.
- `user-service/src/config/kafka.js` configures the KafkaJS client and producer.
- `user-service/src/kafka/producer/notification.producer.js` publishes email
  events.
- `notification-service/src/config/kafka.js` configures the consumer client.
- `notification-service/src/kafka/consumer/email.consumer.js` subscribes and
  dispatches messages.
- `notification-service/src/services/email.service.js` sends email through
  SendGrid and retries transient failures.
- `notification-service/src/templates/` contains email templates.

## What Kafka contributes

Without a message broker, the User Service would have to call the email
provider in the same request that creates an account or verifies an OTP. That
couples account operations to SendGrid availability and latency.

Here, the User Service publishes an email event to Kafka and the Notification
Service consumes it separately. The producer waits for Kafka to accept the
message, but it does not wait for SendGrid to finish sending the email. This
separates the email-delivery work from the user-facing account operation and
allows the Notification Service to process events independently.

Kafka is not itself an email server. It durably transports messages between
the services; SendGrid performs the actual email delivery.

## 1. Starting the local Kafka environment

The repository already defines the local Kafka infrastructure in
`docker-compose.yml`, so a separate Kafka installation is not required for
local development. Install Docker Desktop, start it, then run these commands
from the repository root:

```powershell
docker compose up -d zookeeper kafka kafka-ui
docker compose ps
```

The compose setup uses:

| Component | Purpose | Local address |
| --- | --- | --- |
| Zookeeper | Kafka coordination for this compose deployment | `localhost:2181` |
| Kafka host listener | Broker endpoint for Node services on the host | `localhost:9093` |
| Kafka container listener | Broker endpoint for other containers | `kafka:9092` |
| Kafka UI | Browser-based topic/message inspection | `http://localhost:8080` |

Kafka advertises two listeners for this reason: `kafka:9092` is resolvable
inside the Docker network, while `localhost:9093` is reachable from a process
running directly on the host. A client must use the address appropriate to
where it runs. The current Node services run on the host during local
development and default to `localhost:9093`.

The compose file configures one Kafka broker and enables automatic topic
creation. This is convenient for development, not a highly available
production cluster. It also uses the Zookeeper-based Confluent image; modern
Kafka deployments may use KRaft instead.

## 2. Configure and start the services

The producer and consumer are separate Node.js services. Configure
`user-service/.env` with:

```dotenv
KAFKA_BROKER=localhost:9093
KAFKA_CLIENT_ID=user-service
```

Configure `notification-service/.env` with:

```dotenv
KAFKA_BROKER=localhost:9093
KAFKA_CLIENT_ID=notification-service
SENDGRID_API_KEY=<your SendGrid API key>
MAIL_SEND=<verified SendGrid sender address>
```

Do not commit real API keys or `.env` files. The notification process checks
that these required settings exist before it starts consuming. Install
dependencies if needed:

```powershell
npm install --prefix user-service
npm install --prefix notification-service
```

Start each service in its own PowerShell window:

```powershell
npm run dev --prefix notification-service
```

```powershell
npm run dev --prefix user-service
```

The Notification Service connects its consumer and subscribes at startup.
The User Service connects its producer when the first notification is sent.
For the complete OTP flow, the User Service also needs its PostgreSQL and
Redis dependencies configured and running.

## 3. Producer: creating and publishing an event

The User Service calls `notificationProducer.sendOtpEmail(email, otp, ttlMinutes)`
when it starts an OTP verification flow. After successful OTP verification and
user creation, it calls `sendWelcomeEmail(email, firstName)`.

The producer wraps each event in a Kafka message with:

- **Topic**: `notification.otp-email` or `notification.welcome-email`.
- **Key**: `otp-<email>` or `welcome-<email>`.
- **Value**: JSON data such as `{ "email": "...", "otp": "...", "ttlMinutes": 5 }`
  or `{ "email": "...", "firstName": "..." }`.
- **Timestamp**: the current time in milliseconds as a string.

Kafka message keys influence partition selection. Keeping the same key can
keep related messages on the same partition, which can preserve ordering for
that key. The current code does not define a partition count or explicit
partitioner, so the exact partitioning is left to KafkaJS and the topic
configuration.

`user-service/src/config/kafka.js` creates a KafkaJS producer with retries,
idempotence enabled, and automatic topic creation enabled. The producer
connection is established lazily by `initialize()` on the first send. The
publish method awaits `producer.send()`, logs the returned partition and
offset, and propagates errors. This means a broker failure can still make the
calling operation fail even though SendGrid delivery is asynchronous.

## 4. Topics and consumers

The producer's shared topic constants include:

- `notification.otp-email`
- `notification.welcome-email`
- `notification.booking-email`
- `notification.payment-email`

The current Notification Service's local topic constants contain only the OTP
and welcome topics. At startup, the consumer subscribes to the values of those
local constants with `fromBeginning: false`; it then runs a KafkaJS
`eachMessage` handler.

For each message, the consumer:

1. Logs the topic, partition, and offset.
2. Parses the message value as JSON.
3. Routes by topic in `handleMessage`.
4. Validates the minimum required fields for OTP or welcome email.
5. Calls the matching method in `emailService`.

The consumer uses the group ID `notification-service-group`. Kafka assigns
partitions among active consumers in the same group, so this is how the
service can scale to multiple instances. A consumer group tracks its offsets
in Kafka, allowing processing to resume after a restart.

The current code subscribes to OTP and welcome topics only. Although the
consumer switch includes booking cases, those topic constants are not defined
in the consumer's local constants and the service has no corresponding email
handlers in this flow. Do not describe booking email processing as currently
wired end-to-end.

## 5. Sending the email and retry behavior

`email.service.js` builds the outgoing email using the relevant template and
calls `@sendgrid/mail`. It retries a failed SendGrid request up to three
attempts with exponential delays: one second, then two seconds. If all attempts
fail, it throws the error.

That error propagates back through `eachMessage`. KafkaJS handles message
offset commits according to its consumer configuration and run loop; on a
process failure or uncommitted message, the event may be delivered again.
Therefore an email send can succeed at the provider while the consumer fails
before its progress is safely recorded, causing a duplicate email on
redelivery. Email delivery should be treated as at-least-once, not exactly-once.

The repository defines a `DLQ_MAX_RETRIES` constant in the shared topic file,
but the email consumer does not currently implement a dead-letter topic or
retry counter. SendGrid retries are in-process retries; they are not a Kafka
dead-letter/retry-topic strategy.

## 6. How to observe the flow

1. Start the Docker Kafka services and both Node services.
2. Open Kafka UI at `http://localhost:8080`.
3. Trigger the repository's OTP email flow. Watch the Notification Service
   logs for a received message and a successful email attempt.
4. Inspect the `notification.otp-email` topic in Kafka UI. Also check the
   `notification.welcome-email` topic after successful OTP verification.

Kafka UI can help confirm topic creation, partitions, and message payloads.
Remember that the payload includes an OTP, so do not expose real OTP messages
in screenshots, shared logs, or public environments.

## Reliability, security, and production improvements

- **Protect sensitive message data.** The OTP is currently included in a
  Kafka message as plaintext JSON. Use strict broker/network access controls,
  TLS and authentication in deployed environments, short retention where
  appropriate, and avoid logging message payloads. Consider whether an
  alternative OTP-delivery design reduces the exposure window.
- **Use explicit topic provisioning.** Automatic topic creation is handy
  locally, but production should provision topics with deliberate partition
  counts, replication, retention, and access-control settings.
- **Make handlers idempotent.** Kafka delivery can repeat. Persist a
  notification/event ID and record completed work, or use a provider-side
  idempotency facility where available, to reduce duplicate emails.
- **Add a retry and dead-letter policy.** Classify transient versus permanent
  provider failures, use bounded retry topics/backoff, and route exhausted
  messages to a DLQ with monitoring and a replay process.
- **Monitor the consumer.** Track consumer lag, send failures, retry counts,
  DLQ volume, and broker/consumer health. Alert on sustained delivery delays.
- **Plan shutdown and recovery.** Disconnect producers and consumers cleanly,
  ensure in-flight messages are handled safely, and document replay behavior.
- **Design for schemas.** Validate event shape and version message contracts
  as producer and consumer evolve independently. The current code uses plain
  JSON without a schema registry or explicit version field.
- **Avoid claiming exactly-once email delivery.** Kafka's transaction and
  idempotent-producer features do not make an external SendGrid side effect
  exactly-once. The provider call and Kafka offset update are not one atomic
  transaction.

## Interview-ready summary

> “The User Service is the producer and the Notification Service is the
> consumer. The user service publishes JSON email events to separate OTP and
> welcome topics. Kafka acknowledges the publish, and a consumer in the
> `notification-service-group` reads the message, validates it, chooses a
> template, and sends it through SendGrid. Separating these services means
> account logic does not need to wait for the email provider, and Kafka gives
> us buffering and independent scaling. We use keys for message partitioning
> and consumer groups for parallel processing. We still need to design for
> duplicate delivery: the current SendGrid retries can fail after a provider
> success, so production hardening would add idempotency, explicit retry/DLQ
> handling, secured broker transport, and monitoring. The local Compose setup
> provides a single Zookeeper-backed Kafka broker for development, not
> production availability.”

## Common follow-up questions

**Why not send the email directly in the request?** Direct sending couples
request latency and availability to SendGrid. Kafka buffers work and lets a
separate service consume it. The producer still needs Kafka available to
publish successfully.

**What is a topic?** A named stream of records. This project uses different
topics for OTP and welcome email events so consumers can route them by event
type.

**What does a message key do?** Kafka uses it when assigning a message to a
partition. Messages with the same key are generally routed to the same
partition, which can preserve per-key ordering.

**What is a consumer group?** A set of consumer instances sharing work. Kafka
assigns partitions among group members and stores group offsets.

**Can this send an email twice?** Yes. Provider delivery and offset progress
are not an atomic transaction. A crash or retry after SendGrid accepted the
email can lead to redelivery. Add idempotency if duplicate notifications are
unacceptable.

**How do host and container broker URLs differ?** A process on the host uses
`localhost:9093`; a process inside the Compose network should use
`kafka:9092`. Kafka's advertised listeners tell clients which address to use
after bootstrap.
