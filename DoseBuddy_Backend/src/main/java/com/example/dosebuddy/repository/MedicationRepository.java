package com.example.dosebuddy.repository;

import com.example.dosebuddy.model.Medication;
import com.example.dosebuddy.model.User;
import org.springframework.data.jpa.repository.EntityGraph;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import jakarta.persistence.LockModeType;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.LocalDate;
import java.util.Collection;
import java.util.List;
import java.util.Optional;

public interface MedicationRepository extends JpaRepository<Medication, Long> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("SELECT m FROM Medication m WHERE m.id = :id")
    Optional<Medication> findByIdForUpdate(@Param("id") Long id);


    List<Medication> findByUserAndStartDateLessThanEqualAndEndDateGreaterThanEqual(
            User user,
            LocalDate start,
            LocalDate end
    );

    List<Medication> findByStartDateLessThanEqualAndEndDateGreaterThanEqual(
            LocalDate start,
            LocalDate end
    );

    @EntityGraph(attributePaths = {"times", "user"})
    @Query("SELECT DISTINCT m FROM Medication m WHERE m.startDate <= :today AND m.endDate >= :today")
    List<Medication> findScheduledTodayWithTimesAndUser(@Param("today") LocalDate today);

    @EntityGraph(attributePaths = "user")
    @Query("SELECT m FROM Medication m WHERE m.id IN :ids")
    List<Medication> findAllWithUserByIds(@Param("ids") Collection<Long> ids);

    @EntityGraph(attributePaths = {"times", "user"})
    @Query("SELECT DISTINCT m FROM Medication m " +
           "WHERE m.user = :user AND m.startDate <= :end AND m.endDate >= :start")
    List<Medication> findScheduledInRange(@Param("user") User user,
                                          @Param("start") LocalDate start,
                                          @Param("end") LocalDate end);

    @Query("SELECT MIN(m.startDate) FROM Medication m WHERE m.user = :user")
    LocalDate findEarliestStartDate(@Param("user") User user);

    List<Medication> findByUser_IdOrderByNameAsc(Long userId);
}
