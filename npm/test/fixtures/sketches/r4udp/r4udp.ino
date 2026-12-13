#include <WiFiS3.h>

// r4udp — compiled-sketch WiFiUdp cell (see npm/test/udp-sketch.test.mjs).
// Sends "udp-ping" to a test-hosted dgram echo server at fixed
// 127.0.0.1:18888, then prints the echoed payload as UDP-ECHO:<payload>.
WiFiUDP udp;
const uint16_t kEchoPort = 18888;
const uint16_t kLocalPort = 18889;

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("UDP-BEGIN");
  int st = WiFi.begin("test-ssid", "test-pass");
  Serial.print("STATUS=");
  Serial.println(st);
  if (!udp.begin(kLocalPort)) {
    Serial.println("UDP-BIND-FAIL");
    Serial.println("UDP-DONE");
    return;
  }
  Serial.println("UDP-BOUND");
  IPAddress echoIp(127, 0, 0, 1);
  if (udp.beginPacket(echoIp, kEchoPort)) {
    udp.write((const uint8_t *)"udp-ping", 8);
    udp.endPacket();
    Serial.println("UDP-SENT");
  } else {
    Serial.println("UDP-BEGINPACKET-FAIL");
  }
  int packetSize = 0;
  for (int i = 0; i < 400 && packetSize == 0; i++) {
    delay(25);
    packetSize = udp.parsePacket();
  }
  Serial.print("UDP-PARSE=");
  Serial.println(packetSize);
  if (packetSize > 0) {
    char buf[256];
    int len = udp.read(buf, sizeof(buf) - 1);
    if (len > 0) {
      buf[len] = 0;
      Serial.print("UDP-ECHO:");
      Serial.println(buf);
    } else {
      Serial.println("UDP-READ-FAIL");
    }
  } else {
    Serial.println("UDP-TIMEOUT");
  }
  udp.stop();
  Serial.println("UDP-DONE");
}
void loop() { delay(1000); }
