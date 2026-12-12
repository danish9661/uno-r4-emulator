#include <WiFiS3.h>
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("SCAN-BEGIN");
  int n = WiFi.scanNetworks();
  Serial.print("SCAN-COUNT=");
  Serial.println(n);
  for (int i = 0; i < n; i++) {
    Serial.print("AP:");
    Serial.print(WiFi.SSID(i));
    Serial.print("|");
    Serial.println((long)WiFi.RSSI(i));
  }
  Serial.print("CONNECTING");
  int st = WiFi.begin("test-ssid", "test-pass");
  Serial.print(" STATUS=");
  Serial.println(st);
  WiFiClient client;
  if (client.connect("127.0.0.1", 18765)) {
    Serial.println("TCP-OK");
    client.println("GET /hello HTTP/1.0");
    client.println("Host: 127.0.0.1");
    client.println();
    while (client.connected() || client.available()) {
      char c = client.read();
      if (c == -1) break;
      Serial.write(c);
    }
    client.stop();
    Serial.println("TCP-DONE");
  } else {
    Serial.println("TCP-FAIL");
  }
  Serial.println("ALL-DONE");
}
void loop() { delay(1000); }
