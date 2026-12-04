package com.example.dosebuddy.model;

import jakarta.persistence.*;
import java.time.LocalDateTime;
import java.time.ZoneOffset;

@Entity
@Table(name = "symptom_entries", indexes = {
        @Index(name = "idx_symptom_user_onset", columnList = "user_id,onset_at")
})
public class SymptomEntry {
    @Id @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;
    @Column(name = "user_id", nullable = false)
    private Long userId;
    @Column(name = "medication_id")
    private Long medicationId;
    @Column(nullable = false, length = 120)
    private String symptom;
    @Column(nullable = false)
    private Integer severity;
    @Column(name = "onset_at", nullable = false)
    private LocalDateTime onsetAt;
    @Column(name = "duration_minutes")
    private Integer durationMinutes;
    @Column(name = "time_zone", nullable = false, length = 64)
    private String timeZone;
    @Column(length = 2000)
    private String notes;
    @Column(name = "possible_side_effect", nullable = false)
    private boolean possibleSideEffect;
    @Column(nullable = false, length = 16)
    private String status = "ONGOING";
    @Column(name = "resolved_at")
    private LocalDateTime resolvedAt;
    @Column(name = "created_at", nullable = false, updatable = false)
    private LocalDateTime createdAt;
    @Column(name = "updated_at", nullable = false)
    private LocalDateTime updatedAt;

    @PrePersist void onCreate() { createdAt = LocalDateTime.now(ZoneOffset.UTC); updatedAt = createdAt; }
    @PreUpdate void onUpdate() { updatedAt = LocalDateTime.now(ZoneOffset.UTC); }
    public Long getId(){return id;} public Long getUserId(){return userId;} public void setUserId(Long v){userId=v;}
    public Long getMedicationId(){return medicationId;} public void setMedicationId(Long v){medicationId=v;}
    public String getSymptom(){return symptom;} public void setSymptom(String v){symptom=v;}
    public Integer getSeverity(){return severity;} public void setSeverity(Integer v){severity=v;}
    public LocalDateTime getOnsetAt(){return onsetAt;} public void setOnsetAt(LocalDateTime v){onsetAt=v;}
    public Integer getDurationMinutes(){return durationMinutes;} public void setDurationMinutes(Integer v){durationMinutes=v;}
    public String getTimeZone(){return timeZone;} public void setTimeZone(String v){timeZone=v;}
    public String getNotes(){return notes;} public void setNotes(String v){notes=v;}
    public boolean isPossibleSideEffect(){return possibleSideEffect;} public void setPossibleSideEffect(boolean v){possibleSideEffect=v;}
    public String getStatus(){return status;} public void setStatus(String v){status=v;}
    public LocalDateTime getResolvedAt(){return resolvedAt;} public void setResolvedAt(LocalDateTime v){resolvedAt=v;}
    public LocalDateTime getCreatedAt(){return createdAt;} public LocalDateTime getUpdatedAt(){return updatedAt;}
}
