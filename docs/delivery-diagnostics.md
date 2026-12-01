# OpenChat delivery diagnostics

OpenChat exposes delivery evidence from a direct OpenChat account session at
`GET /api/client-logs/delivery/{messageId}`. Use the message ID returned by
OpenChat when the message was sent. The caller must currently belong to the
conversation. The route gives missing, deleted, inaccessible and ambiguous messages the
same 404 response. It returns uncached metadata for the signed-in account.
Embedded sessions and agent keys cannot use this route. Reads and reports
share a limit of 120 requests per minute per account per serving process.
The service returns 429 and Retry-After when a request limit is reached.

- `serverAcceptance` reflects the persisted OpenChat message and its creation
  time, when available.
- `pushEnqueue.native` reflects a successful Expo push ticket for at least one
  registration on the caller's account. `pushEnqueue.web` reflects a successful
  web push provider response. Both describe provider acceptance. Query as the
  recipient to inspect these stages.
- `clientDelivery` reflects the first authenticated report from a compatible
  native client that handled the notification in the foreground or processed its
  tap. End users opt in through Settings › Notifications › Send delivery reports.
  This switch defaults off for each account on each device. Turning it off stops
  new reports. Evidence already sent expires on the existing schedule.
  A report is evidence about the app callback. Lock-screen presentation,
  app background execution, the viewer reading the message, and browser push
  delivery are outside the scope of that evidence.

The server holds up to 10,000 recipient/message records per process for at most
24 hours of lookup. Missing collection, older clients, unsupported paths,
expiry, capacity eviction, restarts and requests served by another replica can
all yield `unknown`. The route provides no raw log or provider-response access.
Neither diagnostic lookup nor receipt reporting returns any user, device,
subscription or notification payload details.

For a controlled check, send a test message between two test accounts using the
normal chat send path. Query with the recipient's direct session and the message
ID. Enable Send delivery reports on the recipient's registered compatible native
client, then observe the foreground receive
or tap the notification, then query again to compare provider and client
evidence. Query the same ID with an unrelated test account and confirm the same
404 response as for a missing message ID. A third test using an older client
can have provider acceptance and unknown client delivery.
