package com.example.dosebuddy.dto;

import com.fasterxml.jackson.annotation.JsonIgnore;
import java.time.OffsetDateTime;

public class SymptomEntryRequest {
    private String symptom; private Integer severity; private OffsetDateTime onsetAt;
    private Integer durationMinutes; private String timeZone; private String notes;
    private Long medicationId; private Boolean possibleSideEffect; private String status;
    public String getSymptom(){return symptom;} public void setSymptom(String v){symptom=v;}
    public Integer getSeverity(){return severity;} public void setSeverity(Integer v){severity=v;}
    public OffsetDateTime getOnsetAt(){return onsetAt;} public void setOnsetAt(OffsetDateTime v){onsetAt=v;}
    public Integer getDurationMinutes(){return durationMinutes;} public void setDurationMinutes(Integer v){durationMinutes=v;}
    public String getTimeZone(){return timeZone;} public void setTimeZone(String v){timeZone=v;}
    public String getNotes(){return notes;} public void setNotes(String v){notes=v;}
    /* Jackson calls this setter even when JSON explicitly contains medicationId:null.
       That lets PATCH distinguish a clear from an omitted field. */
    private boolean medicationIdSpecified;
    public Long getMedicationId(){return medicationId;}
    public void setMedicationId(Long v){medicationId=v; medicationIdSpecified=true;}
    @JsonIgnore public boolean isMedicationIdSpecified(){return medicationIdSpecified;}
    public Boolean getPossibleSideEffect(){return possibleSideEffect;} public void setPossibleSideEffect(Boolean v){possibleSideEffect=v;}
    public String getStatus(){return status;} public void setStatus(String v){status=v;}

    @JsonIgnore public boolean hasPatchFields(){
        return symptom != null || severity != null || onsetAt != null || durationMinutes != null ||
                timeZone != null || notes != null || medicationIdSpecified ||
                possibleSideEffect != null || status != null;
    }
}
