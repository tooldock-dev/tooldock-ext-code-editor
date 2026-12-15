package dev.tooldock.devloop;

/** 完整建置：產生 target/classes、相依 classpath、（可能有的）可執行 jar。 */
interface Bootstrap {
    /**
     * @param config 設定
     * @param workDir .devloop 資料夾
     * @return 建置結果；失敗時丟出例外
     */
    ProjectState build(Config config, java.nio.file.Path workDir) throws Exception;

    /** 完整建置後的 class 輸出資料夾（會複製到 staging）。 */
    java.nio.file.Path classesDir(Config config);
}
