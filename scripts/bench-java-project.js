'use strict';
/** Java 評估共用的測試專案：Spring Boot 3.4.1（web＋actuator）的 Maven 專案；啟動完成時印出 READY 後結束 */
const fs = require('fs');
const path = require('path');

const CLASSES = 60;
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };

/** 建立 Spring Boot 測試專案 */
/** javaVersion：pom 的 java.version（預設 21） */
function makeProject(dir, { javaVersion = 21 } = {}) {
  write(path.join(dir, 'pom.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.4.1</version></parent>
  <groupId>bench</groupId><artifactId>demo</artifactId><version>1.0</version>
  <properties><java.version>${javaVersion}</java.version></properties>
  <dependencies>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>
  </dependencies>
</project>
`);
  // 隨機 port：本機 8080 被其他程式佔用時也能啟動
  write(path.join(dir, 'src/main/resources/application.properties'), 'server.port=0\n');
  const pkg = path.join(dir, 'src/main/java/bench');
  write(path.join(pkg, 'DemoApplication.java'), `package bench;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;

@SpringBootApplication
public class DemoApplication {
    public static void main(String[] args) {
        SpringApplication.run(DemoApplication.class, args);
    }

    @EventListener(ApplicationReadyEvent.class)
    public void ready() {
        String marker = "READY";
        System.out.println(marker);
        System.exit(0);
    }
}
`);
  for (let i = 0; i < CLASSES; i++) {
    const dep = i > 0 ? `Service${i - 1}` : null;
    write(path.join(pkg, `Service${i}.java`), `package bench;

import java.util.*;
import org.springframework.stereotype.Service;

@Service
public class Service${i} {
${dep ? `    private final ${dep} dep;\n    public Service${i}(${dep} dep) { this.dep = dep; }\n` : ''}
    public List<String> items(int n) {
        List<String> out = new ArrayList<>();
        for (int k = 0; k < n; k++) out.add("item-" + k + "-${i}");
        return out;
    }

    public Map<String, Integer> count(List<String> xs) {
        Map<String, Integer> m = new HashMap<>();
        for (String x : xs) m.merge(x.substring(0, Math.min(3, x.length())), 1, Integer::sum);
        return m;
    }
}
`);
    if (i % 6 === 0) {
      write(path.join(pkg, `Controller${i}.java`), `package bench;

import java.util.*;
import org.springframework.web.bind.annotation.*;

@RestController
public class Controller${i} {
    private final Service${i} svc;
    public Controller${i}(Service${i} svc) { this.svc = svc; }

    @GetMapping("/c${i}/{n}")
    public Map<String, Integer> get(@PathVariable int n) { return svc.count(svc.items(n)); }
}
`);
    }
  }
}

module.exports = { makeProject, CLASSES };
