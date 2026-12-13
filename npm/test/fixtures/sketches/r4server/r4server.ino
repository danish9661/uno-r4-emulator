#include <WiFiS3.h>

// r4server — compiled-sketch WiFiServer cell (see
// npm/test/server-sketch.test.mjs). Real WiFiS3 1.6.0 API:
// WiFiServer(port) has no port getter, so the listening port is this
// fixed high port (chosen free in the test env; port 80 would need
// privilege). One-shot: accept one client, read its request line,
// reply "server-ok", stop the client, print SERVER-DONE.
WiFiServer server(18080);
bool done = false;

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("SERVER-BEGIN");
  int st = WiFi.begin("test-ssid", "test-pass");
  Serial.print("STATUS=");
  Serial.println(st);
  server.begin();
  Serial.println(server ? "SERVER-READY" : "SERVER-BIND-FAIL");
}

void loop() {
  if (done) {
    delay(1000);
    return;
  }
  WiFiClient client = server.available();
  if (!client) {
    delay(10);
    return;
  }
  Serial.println("SERVER-CLIENT");
  String line;
  unsigned long t0 = millis();
  while (millis() - t0 < 5000) {
    if (client.available()) {
      char c = (char)client.read();
      if (c == '\n') break;
      if (c != '\r') line += c;
    } else {
      delay(10);
    }
  }
  Serial.print("SERVER-REQ:");
  Serial.println(line);
  client.write((const uint8_t *)"server-ok", 9);
  client.stop();
  Serial.println("SERVER-DONE");
  done = true;
}
