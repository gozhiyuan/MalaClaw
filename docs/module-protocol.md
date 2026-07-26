# Python module protocol

Scientific adapters receive one JSON request on stdin and write one JSON
response as the final stdout line. The request must include `protocol: 1` and
an operation. Adapters may log diagnostics before the final line, but may only
write declared workspace-relative artifacts. Validate responses in TypeScript
before they affect flow state or publication evidence.
